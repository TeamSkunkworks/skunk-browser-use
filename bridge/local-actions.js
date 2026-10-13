import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { StringDecoder } from 'string_decoder';
import { killProcessTree } from './agy-client.js';
import { clampInt } from '../extension/agent/page-tools.js';
import { localActionsFor } from '../extension/agent/exec-scope.js';

const LIST_ENTRY_LIMIT = 200;
const READ_CHARS_DEFAULT = 8000;
const READ_CHARS_MAX = 20000;
const READ_BYTES_LIMIT = 256 * 1024;
const WRITE_BYTES_LIMIT = 1024 * 1024;
const SHELL_OUTPUT_LIMIT = 8000;
const SHELL_TIMEOUT_DEFAULT_MS = 30000;
const SHELL_TIMEOUT_MIN_MS = 1000;
const SHELL_TIMEOUT_MAX_MS = 120000;
const DRIVE_LETTER_START = 'C'.charCodeAt(0);
const DRIVE_LETTER_COUNT = 24;

function formatBytes(bytes) {
  const gib = bytes / 1024 ** 3;
  if (gib >= 1) return `${gib.toFixed(1)} GB`;
  return `${Math.round(bytes / 1024 ** 2)} MB`;
}

function formatUptime(seconds) {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return `${days}d ${hours}h ${minutes}m`;
}

async function driveLines() {
  const roots = process.platform === 'win32'
    ? Array.from({ length: DRIVE_LETTER_COUNT }, (_, index) => `${String.fromCharCode(DRIVE_LETTER_START + index)}:\\`)
    : ['/'];
  const lines = [];
  for (const root of roots) {
    try {
      const stats = await fs.promises.statfs(root);
      lines.push(`  ${root} ${formatBytes(stats.bavail * stats.bsize)} free of ${formatBytes(stats.blocks * stats.bsize)}`);
    } catch (_) {}
  }
  return lines.length > 0 ? lines : ['  (none)'];
}

async function systemInfo() {
  const cpus = os.cpus();
  return [
    `OS: ${os.type()} ${os.release()} (${os.arch()})`,
    `CPU: ${cpus[0]?.model?.trim() || 'unknown'}, ${cpus.length} logical cores`,
    `Memory: ${formatBytes(os.freemem())} free of ${formatBytes(os.totalmem())}`,
    `Uptime: ${formatUptime(os.uptime())}`,
    'Drives:',
    ...(await driveLines()),
  ].join('\n');
}

function requireAbsolute(value, field = 'path') {
  const target = String(value ?? '');
  if (!path.isAbsolute(target)) throw new Error(`${field} must be an absolute path`);
  return target;
}

async function listDir(action) {
  const dir = requireAbsolute(action.path);
  const entries = (await fs.promises.readdir(dir, { withFileTypes: true }))
    .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
  const shown = entries
    .slice(0, LIST_ENTRY_LIMIT)
    .map((entry) => `${entry.name}${entry.isDirectory() ? '/' : ''}`);
  const more = entries.length > LIST_ENTRY_LIMIT ? [`... ${entries.length - LIST_ENTRY_LIMIT} more`] : [];
  return [`${entries.length} entries in ${dir}`, ...shown, ...more].join('\n');
}

async function readFile(action) {
  const file = requireAbsolute(action.path);
  const limit = clampInt(action.maxLength, 1, READ_CHARS_MAX, READ_CHARS_DEFAULT);
  const stats = await fs.promises.stat(file);
  if (!stats.isFile()) throw new Error('path is not a file');
  const handle = await fs.promises.open(file, 'r');
  let bytes;
  try {
    const buffer = Buffer.alloc(Math.min(stats.size, READ_BYTES_LIMIT));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    bytes = buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
  if (bytes.includes(0)) throw new Error('file looks binary; read_file reads text only');
  const text = bytes.toString('utf8');
  const body = text.slice(0, limit);
  if (!body) return '(empty file)';
  const truncated = stats.size > bytes.length || text.length > limit;
  return truncated ? `${body}\n[truncated: ${stats.size} bytes total]` : body;
}

async function writeFile(action) {
  const file = requireAbsolute(action.path);
  const content = String(action.content ?? '');
  const size = Buffer.byteLength(content, 'utf8');
  if (size > WRITE_BYTES_LIMIT) throw new Error(`content is ${size} bytes, the limit is ${WRITE_BYTES_LIMIT}`);
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  await fs.promises.writeFile(file, content, 'utf8');
  return `wrote ${size} bytes to ${file}`;
}

function shellInvocation(command) {
  if (process.platform === 'win32') {
    return {
      file: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ${command}; $ok = $?; $code = $LASTEXITCODE; if ($null -ne $code) { exit $code }; if (-not $ok) { exit 1 }`],
    };
  }
  return { file: '/bin/sh', args: ['-c', command] };
}

function killShell(child) {
  if (process.platform === 'win32') {
    killProcessTree(child);
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch (_) {}
}

function appendCapped(current, text) {
  if (current.length >= SHELL_OUTPUT_LIMIT) return current;
  return (current + text).slice(0, SHELL_OUTPUT_LIMIT);
}

function withTruncation(raw) {
  const text = raw.trimEnd();
  return raw.length >= SHELL_OUTPUT_LIMIT ? `${text}\n[truncated]` : text;
}

function formatShellResult({ code, stdout, stderr, timedOut, timeoutMs }) {
  const lines = [timedOut ? `timed out after ${timeoutMs} ms` : `exit code ${code}`];
  if (stdout.trim()) lines.push(`stdout:\n${withTruncation(stdout)}`);
  if (stderr.trim()) lines.push(`stderr:\n${withTruncation(stderr)}`);
  if (!stdout.trim() && !stderr.trim()) lines.push('(no output)');
  return lines.join('\n');
}

async function runShell(action, signal) {
  const command = String(action.command ?? '').trim();
  const cwd = action.cwd ? requireAbsolute(action.cwd, 'cwd') : undefined;
  const timeoutMs = clampInt(action.timeoutMs, SHELL_TIMEOUT_MIN_MS, SHELL_TIMEOUT_MAX_MS, SHELL_TIMEOUT_DEFAULT_MS);
  const { file, args } = shellInvocation(command);
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      cwd,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    const kill = () => killShell(child);
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const finish = (settle, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', kill);
      settle(value);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    signal?.addEventListener('abort', kill, { once: true });
    child.stdout.on('data', (chunk) => {
      stdout = appendCapped(stdout, stdoutDecoder.write(chunk));
    });
    child.stderr.on('data', (chunk) => {
      stderr = appendCapped(stderr, stderrDecoder.write(chunk));
    });
    child.on('error', (err) => finish(reject, err));
    child.on('close', (code) => {
      stdout = appendCapped(stdout, stdoutDecoder.end());
      stderr = appendCapped(stderr, stderrDecoder.end());
      if (signal?.aborted) {
        finish(reject, new Error('Operation aborted by user'));
        return;
      }
      finish(resolve, formatShellResult({ code, stdout, stderr, timedOut, timeoutMs }));
    });
  });
}

const HANDLERS = {
  system_info: () => systemInfo(),
  list_dir: (action) => listDir(action),
  read_file: (action) => readFile(action),
  write_file: (action) => writeFile(action),
  shell: (action, signal) => runShell(action, signal),
};

export async function runLocalAction(action, { scope, signal } = {}) {
  const name = String(action?.action || '').toLowerCase().trim();
  if (!localActionsFor(scope).includes(name)) {
    throw new Error(`Action "${name}" is not allowed in the "${scope}" scope`);
  }
  try {
    return await HANDLERS[name](action, signal);
  } catch (err) {
    return `error: ${err.message}`;
  }
}
