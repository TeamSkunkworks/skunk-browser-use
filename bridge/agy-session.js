import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  ACTION_SCHEMA,
  actionFromResultEvent,
  buildObservation,
  buildSessionPreamble,
  cachedAvailableModels,
  findAgyPath,
  parseStreamLine,
  pickDefaultModel,
  spawnAgy,
} from './agy-client.js';

const pendingTempDirs = new Set();

function cleanupDir(dirPath) {
  if (!dirPath) return false;
  try {
    fs.rmSync(dirPath, { recursive: true, force: true });
    pendingTempDirs.delete(dirPath);
    return true;
  } catch (_) {
    pendingTempDirs.add(dirPath);
    return false;
  }
}

function cleanupStaleDirs() {
  for (const dirPath of Array.from(pendingTempDirs)) {
    cleanupDir(dirPath);
  }
  try {
    const tmpRoot = os.tmpdir();
    const entries = fs.readdirSync(tmpRoot);
    for (const entry of entries) {
      if (entry.startsWith('agy-browser-')) {
        cleanupDir(path.join(tmpRoot, entry));
      }
    }
  } catch (_) {}
}

process.once('exit', () => {
  for (const dirPath of Array.from(pendingTempDirs)) {
    try {
      fs.rmSync(dirPath, { recursive: true, force: true });
    } catch (_) {}
  }
});

/**
 * One agy process for a browser run. The working directory is an empty temp
 * folder so the model cannot see the repository. Screenshots stay in the panel;
 * agy stream-json accepts only text, and reading a screenshot file is another model turn.
 */
export class AgySession {
  constructor({ model, effort, goal, threadContext, runId, agyPath } = {}) {
    this.model = model || '';
    this.effort = effort || 'low';
    this.goal = goal || '';
    this.threadContext = threadContext || [];
    this.runId = runId || '';
    this.agyPath = agyPath || findAgyPath();
    this.dir = '';
    this.proc = null;
    this.buffer = '';
    this.waiters = [];
    this.discardedResults = 0;
    this.dead = false;
    this.introduced = false;
    this.revived = false;
  }

  args() {
    let model = this.model;
    if (!model || model === 'default') {
      model = pickDefaultModel(cachedAvailableModels);
      if (!model && cachedAvailableModels.length === 0) model = 'gemini-3.8-flash-low';
    }
    const args = [
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--json-schema', JSON.stringify(ACTION_SCHEMA),
      '--disable-slash-commands',
      '--effort', this.effort || 'low',
    ];
    if (model) args.push('--model', model);
    return args;
  }

  async start() {
    cleanupStaleDirs();
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-browser-'));
    this.dead = false;
    this.buffer = '';
    // A pty echoes the NDJSON line and agy's stream reader never sees it,
    // so the process stays up and the turn never starts. A stdin pipe does.
    this.proc = spawnAgy(this.agyPath, this.args(), {
      cwd: this.dir,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
      windowsHide: true,
    });
    this.proc.stdout.on('data', (data) => this.onData(data.toString()));
    this.proc.stderr.on('data', () => {});
    this.proc.on('error', (err) => {
      this.dead = true;
      this.rejectWaiters(err);
    });
    this.proc.on('exit', () => {
      this.dead = true;
      this.proc = null;
      this.rejectWaiters(new Error('agy session ended'));
    });
  }

  writeMessage(prompt) {
    return new Promise((resolve, reject) => {
      const stdin = this.proc?.stdin;
      if (!stdin || this.dead || stdin.destroyed) {
        reject(new Error('agy session ended'));
        return;
      }
      const line = JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n';
      stdin.write(line, (err) => (err ? reject(err) : resolve()));
    });
  }

  onData(data) {
    this.buffer += data;
    let idx = this.buffer.search(/\r?\n/);
    while (idx !== -1) {
      const line = this.buffer.slice(0, idx);
      const width = this.buffer[idx] === '\r' ? 2 : 1;
      this.buffer = this.buffer.slice(idx + width);
      const event = parseStreamLine(line);
      if (event?.event === 'result') {
        if (this.discardedResults > 0) {
          this.discardedResults -= 1;
        } else if (this.waiters.length > 0) {
          const waiter = this.waiters.shift();
          waiter.resolve(event);
        }
      }
      idx = this.buffer.search(/\r?\n/);
    }
  }

  rejectWaiters(err) {
    this.discardedResults = 0;
    const pending = this.waiters.splice(0);
    for (const waiter of pending) waiter.reject(err, false);
    this.discardedResults = 0;
  }

  waitForResult(signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error('Operation aborted by user'));
        return;
      }
      let settled = false;
      let timer = null;
      let onAbort = null;
      const waiter = {
        resolve: (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (signal && onAbort) signal.removeEventListener('abort', onAbort);
          const idx = this.waiters.indexOf(waiter);
          if (idx !== -1) this.waiters.splice(idx, 1);
          resolve(value);
        },
        reject: (err, discard = true) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (signal && onAbort) signal.removeEventListener('abort', onAbort);
          const idx = this.waiters.indexOf(waiter);
          if (idx !== -1) this.waiters.splice(idx, 1);
          if (discard) this.discardedResults += 1;
          reject(err);
        },
      };
      timer = setTimeout(() => waiter.reject(new Error('agy session timed out')), 120000);
      this.waiters.push(waiter);
      if (signal) {
        onAbort = () => waiter.reject(new Error('Operation aborted by user'));
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  async turn(params, signal) {
    if (signal?.aborted) throw new Error('Operation aborted by user');
    if (!this.proc || this.dead) throw new Error('agy session ended');
    const observation = buildObservation(params);
    let prompt = observation;
    if (!this.introduced) {
      const preamble = buildSessionPreamble({
        goal: this.goal,
        threadContext: this.threadContext,
      });
      prompt = `${this.revived ? 'The previous session ended. Continue the same goal.\n' : ''}${preamble}\n${observation}`;
      this.introduced = true;
    }
    const pending = this.waitForResult(signal);
    try {
      await this.writeMessage(prompt);
    } catch (err) {
      this.rejectWaiters(err);
    }
    const event = await pending;
    const result = event?.result || {};
    if (result.status && result.status !== 'SUCCESS' && !result.structured_output && !result.response) {
      throw new Error(result.error || result.status);
    }
    const action = actionFromResultEvent(event);
    if (!action) throw new Error('No action in agy result');
    return action;
  }

  async ask(params, signal) {
    if (signal?.aborted) throw new Error('Operation aborted by user');
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (signal?.aborted) throw new Error('Operation aborted by user');
      try {
        const action = await this.turn({ ...params, previousError: lastError ? lastError.message : '' }, signal);
        return { action, attempt: attempt + 1, reasoning: '' };
      } catch (err) {
        if (signal?.aborted) throw err;
        if (/session ended|timed out|aborted/i.test(String(err?.message || ''))) throw err;
        lastError = err;
      }
    }
    throw new Error(`Failed to get valid action from agy after 3 attempts. Last error: ${lastError?.message}`);
  }

  async close() {
    const proc = this.proc;
    this.proc = null;
    this.dead = true;
    this.discardedResults = 0;
    this.rejectWaiters(new Error('agy session ended'));
    if (proc) {
      try { proc.stdin?.end(); } catch (_) {}
      try { proc.kill(); } catch (_) {}
      if (typeof proc.once === 'function') {
        await new Promise((resolve) => {
          if (proc.exitCode !== null || (proc.killed && proc.signalCode !== null)) {
            resolve();
            return;
          }
          const timer = setTimeout(resolve, 3000);
          const onDone = () => {
            clearTimeout(timer);
            resolve();
          };
          proc.once('exit', onDone);
          proc.once('close', onDone);
        });
      }
    }
    if (this.dir) {
      if (cleanupDir(this.dir)) {
        this.dir = '';
      }
    }
  }
}

