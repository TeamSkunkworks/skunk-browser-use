import os from 'node:os';
import { closeAgyStatusChecks, getAgyStatus, invalidateAgyStatusCache, STATUS_CACHE_TTL_MS, STATUS_STALE_MAX_MS } from './agy-client.js';
import { AgentSession } from './agent-session.js';
import { AgySession } from './agy-session.js';
import { AgentSessionError } from './agent-session-error.js';
import { createAgentProcessScope, diagnoseAgentCli, findAgentCli, PAUSE_ABORT_REASON } from './agent-process.js';
import { cleanupError } from './cli-process-group.js';
import { claudeBackend } from './claude-backend.js';
import { codexBackend } from './codex-backend.js';
import { grokBackend } from './grok-backend.js';
import { metaBackend } from './meta-backend.js';
import { opencodeBackend } from './opencode-backend.js';
import { activeSessionDirs, cleanupDirAsync } from './session-directories.js';
import { imageAttachmentsAllowed } from '../../extension/shared/exec-scope.js';

const externalBackends = {
  claude: claudeBackend,
  codex: codexBackend,
  grok: grokBackend,
  opencode: opencodeBackend,
  meta: metaBackend,
};
const statusCache = new Map();
const activeStatusChecks = new Set();
const STATUS_SHUTDOWN_TIMEOUT_MS = 5000;
let statusShuttingDown = false;

export function resolveAgentBackend(value, env = process.env) {
  const backend = value == null || value === '' ? env.AGENT_BACKEND?.trim() || 'agy' : value;
  if (typeof backend === 'string' && (backend === 'agy' || Object.hasOwn(externalBackends, backend))) return backend;
  throw new Error('Agent backend must be agy, codex, claude, grok, opencode, or meta.');
}

export function agentSupportsImages(backend) {
  return backend === 'agy' || externalBackends[backend].supportsImages;
}

const RATE_LIMIT_PATTERN = /\b(?:rate.?limit|too many requests|quota exceeded|insufficient_quota|usage limit|billing\s*(?:limit|hard\s*limit|quota|exceeded|disabled|error|account)|(?:http|status|code)\s*[:=]?\s*429)\b/i;

function missingCli(backend, diagnosis = null) {
  const envName = `${backend.toUpperCase()}_PATH`;
  if (diagnosis?.configuredPath && diagnosis?.pathError) {
    return `${envName} (${diagnosis.configuredPath}) is invalid (${diagnosis.pathError}): ${diagnosis.error}`;
  }
  return `Install ${backend} or set ${envName} to its executable, then restart the bridge.`;
}

function classifyBackendTurnError(err) {
  if (err?.code === 'sessionEnded') return 'AGENT_SESSION_ENDED';
  if (err?.code === 'notLoggedIn') return 'AGENT_NOT_LOGGED_IN';
  if (err?.code === 'timeout') return 'AGENT_SESSION_TIMEOUT';
  if (err?.code === 'lineLimitExceeded') return 'AGENT_STREAM_LINE_LIMIT';
  if (err?.code === 'outputLimitExceeded') return 'AGENT_OUTPUT_LIMIT';
  if (err?.code === 'unsupported') return 'AGENT_UNSUPPORTED';
  if (err?.code === 'notInstalled') return 'AGENT_NOT_INSTALLED';
  if (err?.code === 'rateLimit') return 'AGENT_RATE_LIMIT';
  if (typeof err?.message === 'string' && RATE_LIMIT_PATTERN.test(err.message)) return 'AGENT_RATE_LIMIT';
  return 'AGENT_REQUEST_FAILED';
}

export async function getAgentStatus(backend, { force = false } = {}) {
  if (statusShuttingDown) {
    throw Object.assign(new Error('Bridge is shutting down.'), { code: 'bridgeShuttingDown' });
  }
  if (backend === 'agy') return { ...(await getAgyStatus({ force })), backend, supportsImages: true };
  let cached = statusCache.get(backend);
  if (!cached) statusCache.set(backend, cached = {});
  if (!force && cached.value) {
    const age = Date.now() - cached.at;
    if (age < STATUS_CACHE_TTL_MS) return cached.value;
    if (cached.value.loggedIn && age < STATUS_STALE_MAX_MS) {
      refreshExternalStatus(backend, cached, false).catch(() => {});
      return cached.value;
    }
  }
  return refreshExternalStatus(backend, cached, force);
}

async function refreshExternalStatus(backend, cached, force) {
  if (cached.refresh) return cached.refresh;
  const previous = cached.pending;
  if (previous) {
    if (!force) return previous;
    const refresh = () => {
      if (statusCache.get(backend) !== cached) return previous;
      cached.refresh = undefined;
      return getAgentStatus(backend, { force: true });
    };
    cached.refresh = previous.then(refresh, refresh);
    return cached.refresh;
  }
  const adapter = externalBackends[backend];
  const diagnosis = diagnoseAgentCli(backend);
  const { cli, configuredPath, pathError, error: pathErrorMessage } = diagnosis;
  const scope = createAgentProcessScope(cli, os.tmpdir(), backend);
  let statusCleanupError = null;
  const pending = (async () => {
    const base = {
      backend,
      supportsImages: adapter.supportsImages,
      availableModels: [],
      cliPath: cli?.path ?? configuredPath ?? undefined,
      ...(configuredPath ? { configuredPath } : {}),
      ...(pathError ? { pathError } : {}),
    };
    try {
      const checked = await adapter.checkStatus({ cli, signal: scope.signal, run: scope.run, force });
      if (!cli && pathError && pathErrorMessage) {
        return {
          ...base,
          ...checked,
          error: pathErrorMessage,
          errorKey: undefined,
          errorParams: undefined,
          statusCode: checked.reason === 'unsupported' ? 'unsupported' : pathError,
          statusParams: { backend, cliPath: configuredPath, pathEnv: `${backend.toUpperCase()}_PATH` },
        };
      }
      return { ...base, ...checked };
    } catch (err) {
      if (err?.code === 'cliCleanupFailed' || statusShuttingDown) statusCleanupError = err;
      return { ...base, installed: true, loggedIn: false, reason: err.code === 'timeout' ? 'timeout' : 'exited', error: err.message };
    }
  })().then((value) => {
    if (!statusShuttingDown && !cached.refresh) {
      cached.value = value;
      cached.at = Date.now();
    }
    return value;
  }).finally(() => {
    cached.pending = undefined;
  });
  cached.pending = pending;
  const check = {
    scope,
    done: pending.then(() => {
      if (statusCleanupError) throw statusCleanupError;
    }),
  };
  activeStatusChecks.add(check);
  check.done
    .finally(() => scope.waitForExits())
    .then(
      () => {
        activeStatusChecks.delete(check);
      },
      () => {},
    );
  return pending;
}

export function isAgentStatusShuttingDown() {
  return statusShuttingDown;
}

function waitWithDeadline(promise, timeoutMs) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(cleanupError()), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

export async function closeAgentStatusChecks({ timeoutMs = STATUS_SHUTDOWN_TIMEOUT_MS } = {}) {
  statusShuttingDown = true;
  const reason = new Error('Bridge is shutting down.');
  const results = await Promise.allSettled([
    waitWithDeadline(closeAgyStatusChecks(), timeoutMs),
    ...[...activeStatusChecks].flatMap((check) => [
      waitWithDeadline(check.scope.close(reason), timeoutMs),
      waitWithDeadline(check.done, timeoutMs),
    ]),
  ]);
  const failed = results.find((result) => result.status === 'rejected');
  if (failed) throw failed.reason;
}

export function invalidateAgentStatus(backend) {
  if (backend === 'agy') invalidateAgyStatusCache();
  else {
    statusCache.delete(backend);
    externalBackends[backend]?.invalidateStatus?.();
  }
}

export function createAgentSession(backend, options) {
  return backend === 'agy'
    ? new AgySession(options)
    : new CliSession({ ...options, backend }, externalBackends[backend]);
}

export class CliSession extends AgentSession {
  #probeScope;
  #closing;

  constructor(options, adapter, cli = findAgentCli(options.backend)) {
    super(options);
    this.adapter = adapter;
    this.cli = cli;
    this.transport = null;
    this.turnController = null;
    this.turnRequest = null;
  }

  get transportIdentity() {
    return this.transport;
  }

  async start() {
    if (!this.cli) throw new Error(missingCli(this.backend, diagnoseAgentCli(this.backend)));
    if (!this.adapter.supportsImages && (this.attachments.length || this.screenToModel)) {
      throw new Error(`${this.backend} does not support images in the browser bridge.`);
    }
    if (this.#closing) throw new AgentSessionError(`${this.backend} session ended`);
    const generation = this.advanceLifecycle();
    const isStale = () => this.dead || Boolean(this.#closing) || this.lifecycleGeneration !== generation;
    this.dead = false;
    let dir = '';
    let probeScope = null;
    try {
      await this.prepareDirectory(generation);
      dir = this.dir;
      if (isStale()) throw new AgentSessionError(`${this.backend} session ended`);
      this.viewsImages = imageAttachmentsAllowed(this.scope) && (this.attachments.length > 0 || this.screenToModel);
      const { model, effort } = this.modelSettings;
      if (this.backend === 'grok') {
        probeScope = createAgentProcessScope(this.cli, dir, this.backend);
        this.#probeScope = probeScope;
      }
      const transport = await this.adapter.createTransport({
        cli: this.cli, cwd: dir, model, effort, scope: this.scope, mcpAllowedHosts: this.mcpAllowedHosts,
        run: probeScope?.run,
      });
      if (isStale()) {
        await transport?.close?.();
        throw new AgentSessionError(`${this.backend} session ended`);
      }
      this.transport = transport;
    } catch (err) {
      if (this.lifecycleGeneration === generation) {
        const dirClearedBeforeClose = Boolean(dir && this.dir !== dir);
        await this.close();
        if (dirClearedBeforeClose) await cleanupDirAsync(dir);
      } else {
        if (this.#closing) await this.#closing;
        if (probeScope && this.#probeScope !== probeScope) {
          await probeScope.close(new AgentSessionError(`${this.backend} session ended`)).catch(() => {});
        }
        if (dir && this.dir !== dir) {
          activeSessionDirs.delete(dir);
          await cleanupDirAsync(dir);
        }
      }
      throw err;
    }
  }

  async sendTurn(parts, signal, onWritten, meta, imageInput, timing, planOnly = false) {
    const controller = new AbortController();
    this.turnController = controller;
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const transport = this.transport;
    let timer;
    let requestedAt;
    const onActivity = () => {
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(new AgentSessionError(`${this.backend} session timed out`, 'AGENT_SESSION_TIMEOUT')), this.silenceLimitMs);
    };
    onActivity();
    try {
      if (!this.initAt && transport.start) {
        this.spawnedAt = Date.now();
        await transport.start({ signal: combined });
        this.initAt = Date.now();
        onActivity();
      }
      combined.throwIfAborted();
      const prompt = parts.map((part) => part.text).join('\n');
      if (!transport.start) requestedAt = Date.now();
      const onReady = () => {
        if (requestedAt === undefined || timing.readyAt) return;
        timing.readyAt = Date.now();
        timing.startupMs = Math.max(0, timing.readyAt - requestedAt);
      };
      let accepted = false;
      const acceptPrompt = () => {
        if (accepted) return;
        accepted = true;
        this.logPrompt(parts, meta);
        onWritten?.();
      };
      this.turnRequest = transport.request(prompt, {
        signal: combined, onActivity, onReady, onPromptAccepted: acceptPrompt, planOnly, ...imageInput,
      });
      const result = await this.turnRequest;
      acceptPrompt();
      combined.throwIfAborted();
      return {
        event: 'result',
        result: { response: result.text, structured_output: result.structuredOutput },
        reasoning: result.reasoning,
        usage: result.usage,
      };
    } catch (err) {
      const paused = combined.reason === PAUSE_ABORT_REASON && err === PAUSE_ABORT_REASON;
      const waitingForExit = !combined.aborted && err.code === 'previousProcessPending';
      const startupFailed = Boolean(transport.start && !this.initAt);
      if (requestedAt !== undefined && !timing.readyAt && !waitingForExit) {
        timing.failedStartupAt = requestedAt;
      } else if (startupFailed && !waitingForExit) {
        timing.failedStartupAt = this.spawnedAt;
      }
      this.dead = (!paused && !waitingForExit) || startupFailed;
      let error;
      if (signal?.aborted) error = this.userAbortError(signal);
      else if (controller.signal.aborted) error = controller.signal.reason;
      else if (waitingForExit) error = new AgentSessionError(err.message, 'AGENT_PREVIOUS_PROCESS_PENDING');
      else error = new AgentSessionError(err.message, classifyBackendTurnError(err), { errorKey: err.errorKey, errorParams: err.errorParams });
      error.usage = err.usage;
      throw error;
    } finally {
      clearTimeout(timer);
      this.turnController = null;
      this.turnRequest = null;
    }
  }

  readTurnUsage(event) {
    return event.usage || null;
  }

  async close() {
    const closing = this.#closing ??= this.#closeSession();
    try {
      await closing;
    } finally {
      if (this.#closing === closing) this.#closing = null;
    }
  }

  async #closeSession() {
    const closeGeneration = this.advanceLifecycle();
    const reason = new AgentSessionError(`${this.backend} session ended`);
    this.turnController?.abort(reason);
    const probeScope = this.#probeScope;
    const transport = this.transport;
    const turnRequest = this.turnRequest;
    const dir = this.dir;
    this.dead = true;
    try {
      try {
        await probeScope?.close(reason);
      } finally {
        await transport?.close();
      }
    } finally {
      if (this.#probeScope === probeScope) this.#probeScope = null;
      await turnRequest?.catch(() => {});
      if (this.transport === transport) this.transport = null;
      if (this.lifecycleGeneration === closeGeneration) {
        await super.close();
      } else if (dir && this.dir !== dir) {
        activeSessionDirs.delete(dir);
        await cleanupDirAsync(dir);
      }
    }
  }
}
