import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { parseStreamLine, reasoningFromStreamEvent } from './action-parser.js';
import { actionSchemaFor } from './action-schema.js';
import { AgentSession, canViewImages } from './agent-session.js';
import { AgentSessionError } from './agent-session-error.js';
import { agyProcessEnvironment, BRIDGE_AGENT_NAME, bridgeAgentDefinition, cachedAvailableModels, findAgyPath, resolveModelAndEffort, spawnAgy } from './agy-client.js';
import { isAgyLoginFailure } from './agy-login.js';
import { createBoundedLineReader, createReasoningBuffer, REASONING_TURN_LIMIT, STDERR_LIMIT, STREAM_LINE_LIMIT } from './cli-output-limits.js';
import { stopCliGroup, stopUnmanagedCliProcessTree } from './cli-process-group.js';
import { killProcessTree } from './process-tree.js';
import { activeSessionDirs, cleanupDirAsync } from './session-directories.js';
import { normalizeUsage, usageSincePrevious } from './session-usage.js';

export { AgentSession, formatRawResponse, logRejected, RESULT_SILENCE_LIMIT_MS } from './agent-session.js';
export { activeSessionDirs, cleanupDir, cleanupDirAsync, cleanupStaleDirs, retryPendingCleanup, retryPendingCleanupAsync } from './session-directories.js';
export { modelTurnCount, PAGE_REUSE_LIMIT, REANCHOR_TURN_LIMIT, shouldReanchor } from './session-reanchor.js';
export { addUsage, normalizeUsage } from './session-usage.js';

const SCHEMA_ARG_LIMIT = 32 * 1024;
const STDERR_MESSAGE_LIMIT = 500;

function isNonZeroExitCode(code) {
  return Number.isInteger(code) && code !== 0;
}

export function isolateHomeEnabled(env = process.env) {
  return /^(1|true)$/i.test(String(env.AGY_BRIDGE_ISOLATE_HOME || '').trim());
}

export class AgySession extends AgentSession {
  #exitedProc;
  #pathError;
  #spawnError;
  #closing;
  #treeStop;

  constructor(options = {}) {
    super({ ...options, backend: 'agy' });
    const {
      agyPath,
      isolateHome = isolateHomeEnabled(),
      maxLineLength = STREAM_LINE_LIMIT,
      maxReasoningLength = REASONING_TURN_LIMIT,
    } = options;
    try {
      this.agyPath = agyPath || findAgyPath();
    } catch (err) {
      this.#pathError = err;
    }
    this.isolateHome = Boolean(isolateHome);
    this.maxLineLength = maxLineLength;
    this.maxReasoningLength = maxReasoningLength;
    this.cumulativeUsage = null;
    this.usageFieldGaps = null;
    this.proc = null;
    this.lineReader = this.#createLineReader();
    this.stderrDecoder = new StringDecoder('utf8');
    this.stderrTail = '';
    this.reasoningBuffer = createReasoningBuffer(this.maxReasoningLength);
    this.waiters = [];
    this.discardedResults = 0;
    this.discardedUsageQueue = [];
  }

  get transportIdentity() {
    return this.proc;
  }

  get modelSettings() {
    return this.resolvedModelAndEffort || resolveModelAndEffort(cachedAvailableModels, this.model, this.effort);
  }

  isLive() {
    return super.isLive() && this.proc.exitCode == null && !this.proc.killed;
  }

  async close() {
    const closing = this.#closing ??= this.#closeProcess();
    await closing;
    if (this.#closing === closing) this.#closing = null;
  }

  async #closeProcess() {
    this.advanceLifecycle();
    const proc = this.proc;
    this.proc = null;
    this.dead = true;
    this.discardedResults = 0;
    this.rejectWaiters(new AgentSessionError('agy session ended'));
    try {
      if (proc) {
        try { proc.stdin?.end(); } catch (err) { console.error('Failed to end proc stdin:', err); }
      }
      const targetProc = proc ?? this.#exitedProc;
      const stopping = this.#treeStop;
      const groupExit = targetProc && this.#stopProcessTree(targetProc);
      if (groupExit) await groupExit;
      else if (proc) killProcessTree(proc);
      const pendingExit = groupExit ? stopping && targetProc : proc;
      if (typeof pendingExit?.once === 'function' && pendingExit.exitCode === null && pendingExit.signalCode == null) {
        await new Promise((resolve) => {
          const timer = setTimeout(() => onDone(), 3000);
          const onDone = () => {
            clearTimeout(timer);
            pendingExit.off('exit', onDone);
            pendingExit.off('close', onDone);
            resolve();
          };
          pendingExit.once('exit', onDone);
          pendingExit.once('close', onDone);
        });
      }
    } finally {
      proc?.stdout?.destroy();
      proc?.stderr?.destroy();
      this.#exitedProc = null;
      this.#treeStop = null;
      await super.close();
    }
  }

  #stopProcessTree(proc) {
    if (this.#treeStop) return this.#treeStop;
    const stop = process.platform === 'win32' && proc.pid
      ? stopUnmanagedCliProcessTree(proc, this.spawnedAt)
      : stopCliGroup(proc);
    if (stop) {
      stop.catch(() => {});
      this.#treeStop = stop;
    }
    return stop;
  }

  args() {
    const { model, effort } = resolveModelAndEffort(cachedAvailableModels, this.model, this.effort);
    this.resolvedModelAndEffort = { model, effort };
    const includeHosts = process.platform !== 'win32';
    let schema = JSON.stringify(actionSchemaFor(this.scope, this.mcpAllowedHosts, { includeHosts }));
    if (includeHosts && Buffer.byteLength(schema) > SCHEMA_ARG_LIMIT) {
      schema = JSON.stringify(actionSchemaFor(this.scope, this.mcpAllowedHosts, { includeHosts: false }));
    }
    const args = [
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--json-schema', schema,
      '--disable-slash-commands',
      '--effort', effort,
      '--agent', BRIDGE_AGENT_NAME,
    ];
    if (model) args.push('--model', model);
    return args;
  }

  async start() {
    let dir = '';
    let generation;
    try {
      if (this.#pathError) throw this.#pathError;
      if (this.#closing) throw new AgentSessionError('agy session ended');
      generation = this.advanceLifecycle();
      const isStale = () => this.dead || Boolean(this.#closing) || this.lifecycleGeneration !== generation;
      this.dead = false;
      this.#spawnError = null;
      await this.prepareDirectory(generation);
      dir = this.dir;
      if (isStale()) throw new AgentSessionError('agy session ended');
      await this.writeAgentDefinition();
      if (isStale()) throw new AgentSessionError('agy session ended');
      this.lineReader = this.#createLineReader();
      this.stderrDecoder = new StringDecoder('utf8');
      this.stderrTail = '';
      this.reasoningBuffer = createReasoningBuffer(this.maxReasoningLength);
      this.initAt = 0;
      this.cumulativeUsage = null;
      this.usageFieldGaps = null;
      const args = this.args();
      const env = await this.spawnEnv();
      if (isStale()) throw new AgentSessionError('agy session ended');
      this.spawnedAt = Date.now();
      this.proc = spawnAgy(this.agyPath, args, {
        cwd: dir,
        stdio: ['pipe', 'pipe', 'pipe'],
        env,
        windowsHide: true,
      });
      const proc = this.proc;
      let stdinError;
      proc.stdin.on('error', (err) => {
        stdinError ??= err;
        if (this.proc === proc) this.dead = true;
      });
      proc.stdout.on('data', (data) => {
        if (this.proc === proc) this.onData(data);
      });
      proc.stderr.on('data', (data) => {
        if (this.proc === proc) this.onStderr(data);
      });
      proc.on('error', (err) => {
        if (this.proc !== proc) return;
        this.dead = true;
        this.#spawnError = err.code === 'ENOENT'
          ? new AgentSessionError(err.message, 'ENOENT')
          : this.processFailure(err.message, true);
        this.rejectWaiters(this.#spawnError);
      });
      proc.once('exit', () => {
        if (this.proc === proc) this.dead = true;
      });
      proc.once('close', (code) => {
        if (this.proc !== proc) return;
        this.dead = true;
        this.onStderr(this.stderrDecoder.end());
        this.lineReader.end();
        this.#exitedProc = proc;
        this.proc = null;
        this.#stopProcessTree(proc);
        while (this.waiters[0]?.result) this.waiters[0].finish();
        this.rejectWaiters(this.processFailure(stdinError?.message ?? 'agy session ended', Boolean(stdinError) || isNonZeroExitCode(code)));
      });
    } catch (err) {
      if (generation === undefined || this.lifecycleGeneration === generation) {
        const dirClearedBeforeClose = Boolean(dir && this.dir !== dir);
        await this.close();
        if (dirClearedBeforeClose) await cleanupDirAsync(dir);
      } else {
        if (this.#closing) await this.#closing;
        if (dir && this.dir !== dir) {
          activeSessionDirs.delete(dir);
          await cleanupDirAsync(dir);
        }
      }
      throw err;
    }
  }

  async spawnEnv() {
    const env = agyProcessEnvironment();
    if (!this.isolateHome) return env;
    const home = path.join(this.dir, 'home');
    await fs.promises.mkdir(home, { recursive: true });
    delete env.HOMEDRIVE;
    delete env.HOMEPATH;
    return Object.assign(env, {
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: path.join(home, '.config'),
      XDG_DATA_HOME: path.join(home, '.local', 'share'),
      APPDATA: path.join(home, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    });
  }

  async writeAgentDefinition() {
    this.viewsImages = canViewImages(this);
    const agentDir = path.join(this.dir, '.agents', 'agents', BRIDGE_AGENT_NAME);
    await fs.promises.mkdir(agentDir, { recursive: true });
    await fs.promises.writeFile(path.join(agentDir, 'agent.md'), bridgeAgentDefinition({ viewImages: this.viewsImages }), 'utf8');
  }

  decodeChunk(decoder, data) {
    return typeof data === 'string' ? data : decoder.write(data);
  }

  onStderr(data) {
    this.stderrTail = (this.stderrTail + this.decodeChunk(this.stderrDecoder, data)).slice(-STDERR_LIMIT);
  }

  stderrSummary() {
    const text = this.stderrTail.trim();
    return text.length > STDERR_MESSAGE_LIMIT ? text.slice(-STDERR_MESSAGE_LIMIT) : text;
  }

  processFailure(message, failed) {
    const code = failed && isAgyLoginFailure(this.stderrTail) ? 'AGENT_NOT_LOGGED_IN' : undefined;
    return this.withStderr(new AgentSessionError(message, code));
  }

  withStderr(err) {
    const summary = this.stderrSummary();
    if (summary && err && typeof err.message === 'string' && !err.message.includes(summary)) {
      err.message = `${err.message}: ${summary}`;
    }
    return err;
  }

  writeMessage(prompt, parts = [{ kind: 'message', text: prompt }], meta) {
    return new Promise((resolve, reject) => {
      const stdin = this.proc?.stdin;
      if (!stdin || this.dead || stdin.destroyed) {
        reject(new AgentSessionError('agy session ended'));
        return;
      }
      const line = JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n';
      stdin.write(line, (err) => {
        if (err) reject(err);
        else {
          this.logPrompt(parts, meta);
          resolve();
        }
      });
    });
  }

  #createLineReader() {
    return createBoundedLineReader({
      maxLineLength: this.maxLineLength,
      onLine: (line) => this.consumeLine(line),
      onLimitExceeded: () => this.#failLineLimit(),
    });
  }

  #failLineLimit() {
    const proc = this.proc;
    this.proc = null;
    this.dead = true;
    this.reasoningBuffer.clear();
    if (proc) {
      this.#exitedProc = proc;
      try { proc.stdin?.destroy(); } catch {}
      try { proc.stdout?.destroy(); } catch {}
      try { proc.stderr?.destroy(); } catch {}
      if (!this.#stopProcessTree(proc)) killProcessTree(proc);
    }
    this.rejectWaiters(this.withStderr(new AgentSessionError('agy stream record exceeded the line limit', 'AGY_STREAM_LINE_LIMIT')));
  }

  onData(data) {
    if (!data) return;
    this.lineReader.push(data);
  }

  consumeLine(line) {
    const event = parseStreamLine(line);
    if (event) this.noteActivity();
    if (event?.event === 'init' && !this.initAt) this.initAt = Date.now();
    if (event?.event === 'result') {
      const reasoning = this.reasoningBuffer.flush();
      if (this.discardedResults > 0) {
        this.discardedResults -= 1;
        const usage = this.readTurnUsage(event);
        const entry = this.discardedUsageQueue.shift();
        if (usage) {
          this.onDiscardedUsage?.(usage, entry?.runId ?? this.runId, entry?.step ?? null, entry?.queryId ?? null, entry);
        }
      } else {
        const waiter = this.waiters.find((pending) => !pending.result);
        if (!waiter) return;
        waiter.result = reasoning ? { ...event, reasoning } : event;
        waiter.finishIfReady();
      }
    } else {
      const reasoning = reasoningFromStreamEvent(event);
      if (reasoning) this.reasoningBuffer.push(reasoning);
    }
  }

  noteActivity() {
    if (this.dead) return;
    for (const waiter of this.waiters) waiter.restartTimer();
  }

  rejectWaiters(err) {
    this.discardedResults = 0;
    this.discardedUsageQueue = [];
    const pending = this.waiters.splice(0);
    for (const waiter of pending) waiter.reject(err, false);
    this.discardedResults = 0;
    this.discardedUsageQueue = [];
  }

  waitForResult(signal, meta = null, write) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(this.userAbortError(signal));
        return;
      }
      let settled = false;
      let written = !write;
      let timer = null;
      let onAbort = null;
      const proc = this.proc;
      const startTimer = () => {
        clearTimeout(timer);
        timer = setTimeout(() => waiter.reject(new AgentSessionError('agy session timed out', 'AGENT_SESSION_TIMEOUT')), this.silenceLimitMs);
      };
      const cleanup = () => {
        settled = true;
        clearTimeout(timer);
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        const idx = this.waiters.indexOf(waiter);
        if (idx !== -1) this.waiters.splice(idx, 1);
      };
      const waiter = {
        result: null,
        restartTimer: () => {
          if (!waiter.result) startTimer();
        },
        finishIfReady: () => {
          if (!settled && written && waiter.result && !this.dead) waiter.finish();
        },
        finish: () => {
          cleanup();
          resolve(waiter.result);
        },
        reject: (err, discard = true) => {
          if (settled) return;
          cleanup();
          if (discard && waiter.result) {
            err.usage = this.readTurnUsage(waiter.result);
            this.reasoningBuffer.clear();
          } else if (discard) {
            this.discardedResults += 1;
            this.discardedUsageQueue.push({
              runId: meta?.runId ?? this.runId,
              step: Number.isInteger(meta?.step) ? meta.step : null,
              queryId: typeof meta?.queryId === 'string' && meta.queryId ? meta.queryId : null,
              requestId: meta?.requestId,
              attempt: meta?.attempt,
              revives: meta?.revives,
            });
          }
          reject(err);
        },
      };
      startTimer();
      this.waiters.push(waiter);
      if (signal) {
        onAbort = () => waiter.reject(this.userAbortError(signal));
        signal.addEventListener('abort', onAbort, { once: true });
      }
      write?.().then(() => {
        written = true;
        waiter.finishIfReady();
      }).catch((err) => {
        if (!settled && this.proc === proc && !this.dead && err.code !== 'EPIPE') this.rejectWaiters(err);
      });
    });
  }

  async sendTurn(parts, signal, onWritten, meta) {
    if (this.dead) {
      if (this.#spawnError) throw this.#spawnError;
      const proc = this.proc ?? this.#exitedProc;
      throw this.processFailure('agy session ended', isNonZeroExitCode(proc?.exitCode));
    }
    return this.waitForResult(signal, meta, () =>
      this.writeMessage(parts.map((part) => part.text).join('\n'), parts, meta)
        .then(() => onWritten?.()));
  }

  readTurnUsage(event) {
    return usageSincePrevious(this, normalizeUsage(event?.result?.usage));
  }
}

