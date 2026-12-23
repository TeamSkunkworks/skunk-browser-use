import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createBoundedLineReader, createReasoningBuffer, STDERR_LIMIT, STREAM_LINE_LIMIT } from './cli-output-limits.js';
import { PAUSE_ABORT_REASON, runAgentProcess } from './agent-process.js';
import { cleanupError, cliGroupCleanup, stopUnmanagedCliProcessTree, waitForCliClose } from './cli-process-group.js';

const STATUS_TIMEOUT_MS = 15_000;
const CLOSE_TIMEOUT_MS = 1_500;
const LOGIN_HINT = 'Sign in with `grok login` or set `XAI_API_KEY` for the bridge.';
const SUPPORTED_VERSIONS = [
  'grok 1.0.45 (c33bff361a6f)',
  'grok 1.0.104 (c886b8920efa)',
  'grok 1.0.118 (679acdc20aa7)',
];
const SUPPORTED_VERSION_SET = new Set(SUPPORTED_VERSIONS);
const SUPPORTED_VERSION = SUPPORTED_VERSIONS.join(', ');
const UNSUPPORTED_FLAG_PATTERN = /unexpected argument|unknown (?:option|flag)|unrecognized (?:option|flag)/i;
const VERSION_CACHE_LIMIT = 8;
const versionCache = new Map();
const SUPPORT_HINT = 'See “Grok 지원 조건” in README.md.';
const UNSUPPORTED = `The bridge requires ${SUPPORTED_VERSION}, an empty model tool registry before the first prompt, and a turn-completion notification guaranteed to follow all tool events. ${SUPPORT_HINT} Select another provider if these conditions cannot be met.`;
const DENIED_TOOL_CLASSES = ['bash', 'read', 'edit', 'grep', 'mcp', 'webfetch', 'websearch'];
const DENY_ALL_CONFIG = `[permission]
rules = [${DENIED_TOOL_CLASSES.map((tool) => `{ action = "deny", tool = "${tool}" }`).join(', ')}]

[session]
load_envrc = false
`;
const DENIED_PROFILE_TOOL = 'GrokBuild:todo_write';
const TEXT_ONLY_PROFILE = `---
name: browser-bridge-text
description: Text responses for the browser bridge
agentsMd: false
discoverSkills: false
injectDefaultTools: false
toolConfig:
  tools: [{id: '${DENIED_PROFILE_TOOL}'}]
tools: ['${DENIED_PROFILE_TOOL}']
disallowedTools: ['${DENIED_PROFILE_TOOL}']
---
Reply with exactly one JSON object with a top-level "action" string, without Markdown or surrounding text. When asked for a plan, use "action":"plan". The bridge executes browser actions.
`;
const ISOLATION_ENV = {
  GROK_SANDBOX: 'strict',
  GROK_MEMORY: '0',
  GROK_SUBAGENTS: '0',
  GROK_GOAL: '0',
  GROK_WEB_FETCH: '0',
  GROK_LSP_TOOLS: '0',
  GROK_WRITE_FILE: '0',
  GROK_MANAGED_MCPS_ENABLED: '0',
  GROK_MANAGED_MCP_GATEWAY_TOOLS_ENABLED: '0',
};
for (const vendor of ['CURSOR', 'CLAUDE']) {
  for (const feature of ['SKILLS', 'RULES', 'AGENTS', 'MCPS', 'HOOKS']) {
    ISOLATION_ENV[`GROK_${vendor}_${feature}_ENABLED`] = '0';
  }
}
const FORWARDED_ENV = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'XAI_API_KEY', 'GROK_DISABLE_API_KEY_AUTH', 'GROK_FORCE_LOGIN_TEAM_ID',
]);
const USAGE_FIELDS = {
  inputTokens: 'inputTokens',
  outputTokens: 'outputTokens',
  reasoningTokens: 'thinkingTokens',
  cachedReadTokens: 'cacheReadTokens',
  totalTokens: 'totalTokens',
};

function grokError(message, code, extra) {
  return Object.assign(new Error(message), { code, ...extra });
}

function normalizeUsage(raw, includeTotal = true) {
  if (!raw) return undefined;
  const usage = {};
  for (const [key, name] of Object.entries(USAGE_FIELDS)) {
    if (key === 'totalTokens' && !includeTotal) continue;
    const value = raw[key];
    if (Number.isSafeInteger(value) && value >= 0) usage[name] = value;
  }
  return Object.keys(usage).length ? usage : undefined;
}

function rpcError(error, method) {
  const detail = typeof error.data === 'string' ? error.data : error.data?.message;
  const usage = normalizeUsage(error.data?.promptUsage);
  const code = error.code === -32000 || error.data?.http_status === 401
    ? 'notLoggedIn'
    : undefined;
  const failure = grokError(
    code ? LOGIN_HINT : `Grok ${method}: ${detail || error.message || 'ACP request failed'}`,
    code,
    code ? { errorKey: 'bridge.status.grok.notLoggedIn' } : undefined,
  );
  if (usage) failure.usage = usage;
  return failure;
}

async function prepareGrok(root, sourceEnv) {
  const home = path.join(root, '.grok');
  const cwd = path.join(root, 'workspace');
  const profile = path.join(root, 'browser-bridge.md');
  await mkdir(home);
  await mkdir(cwd);
  const env = {};
  let authHome;
  let authPath;
  let userHome;
  for (const [key, value] of Object.entries(sourceEnv)) {
    const name = process.platform === 'win32' ? key.toUpperCase() : key;
    if (name === 'GROK_HOME') authHome = value;
    if (name === 'GROK_AUTH_PATH') authPath = value;
    if (name === (process.platform === 'win32' ? 'USERPROFILE' : 'HOME')) userHome = value;
    if (FORWARDED_ENV.has(name)) env[name] = value;
  }
  const apiKeyDisabled = /^(1|true)$/i.test(env.GROK_DISABLE_API_KEY_AUTH?.trim() ?? '');
  const hasApiKey = !apiKeyDisabled && Boolean(env.XAI_API_KEY?.trim());
  if (authPath || !hasApiKey) {
    const sourceHome = authHome || path.join(userHome || os.homedir(), '.grok');
    env.GROK_AUTH_PATH = path.resolve(authPath || path.join(sourceHome, 'auth.json'));
  }
  await writeFile(path.join(home, 'config.toml'), DENY_ALL_CONFIG);
  await writeFile(profile, TEXT_ONLY_PROFILE);
  Object.assign(env, ISOLATION_ENV, { HOME: root, USERPROFILE: root, GROK_HOME: home, GROK_AGENT: profile });
  return { cwd, env, profile, hasApiKey, apiKeyDisabled };
}

function createTransport({ cli, cwd: sessionRoot, model, effort, closeTimeoutMs, run }, protocol) {
  const closeWaitMs = closeTimeoutMs ?? protocol?.closeTimeoutMs ?? CLOSE_TIMEOUT_MS;
  let child;
  let spawnedAt = 0;
  let stderrTail = '';
  let exitTimer;
  let stdinErrorTimer;
  let root;
  let exited;
  let startPromise;
  let closePromise;
  let failure;
  let pending;
  let nextId = 1;
  let sessionId;
  let turn;
  const observedTools = new Map();

  function clearTimers() {
    clearTimeout(exitTimer);
    clearTimeout(stdinErrorTimer);
    exitTimer = null;
    stdinErrorTimer = null;
  }

  function scheduleStdinError(error) {
    if (failure || exitTimer || stdinErrorTimer) return;
    stdinErrorTimer = setTimeout(() => {
      stdinErrorTimer = null;
      end(grokError(`Grok stdin closed: ${error.message}`, 'sessionEnded'));
    }, closeWaitMs);
  }

  function end(error) {
    failure ??= error;
    pending?.finish(failure);
  }

  function send(frame, onFlushed) {
    const line = `${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`;
    if (!onFlushed) {
      child.stdin.write(line);
      return;
    }
    let settled = false;
    const finishWrite = (err) => {
      if (settled) return;
      settled = true;
      onFlushed(err);
    };
    try {
      child.stdin.write(line, finishWrite);
    } catch (err) {
      finishWrite(err);
    }
  }

  function onLine(line) {
    if (!line.trim() || failure) return;
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      end(grokError('Grok sent an invalid ACP message', 'sessionEnded'));
      return;
    }
    if (frame?.jsonrpc !== '2.0') return;
    const update = frame.method === 'session/update' ? frame.params?.update : undefined;
    if (update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update') {
      end(new Error('Grok emitted a tool event in the isolated session.'));
      void close().catch(() => {});
      return;
    }
    if (pending?.method === 'session/new' && frame.id == null &&
        update?.sessionUpdate === 'available_commands_update' && typeof frame.params.sessionId === 'string') {
      observedTools.set(frame.params.sessionId, update._meta?.tools);
    }
    if (pending?.method === 'session/prompt' && protocol.isTurnComplete(frame, sessionId, pending.id) === true) {
      pending.completed = true;
      if (pending.result) pending.finish(null, pending.result);
      return;
    }
    if (typeof frame.method === 'string') {
      if (frame.id != null) {
        const reply = frame.method === 'session/request_permission'
          ? { result: { outcome: { outcome: 'cancelled' } } }
          : { error: { code: -32601, message: 'Method not found' } };
        send({ id: frame.id, ...reply });
        return;
      }
      if (frame.method !== 'session/update' || !sessionId || frame.params?.sessionId !== sessionId) return;
      if (!turn) return;
      const content = update?.content;
      if (content?.type === 'text' && typeof content.text === 'string') {
        if (update.sessionUpdate === 'agent_message_chunk') {
          if (turn.text.length + content.text.length > STREAM_LINE_LIMIT) {
            failOutputLimit('Grok ACP turn text exceeded the output limit', 'outputLimitExceeded');
            return;
          }
          turn.text += content.text;
        }
        if (update.sessionUpdate === 'agent_thought_chunk') turn.reasoning.push(content.text);
      }
      turn.onActivity?.();
      return;
    }
    if (!pending || frame.id !== pending.id || pending.result) return;
    if (frame.error) pending.finish(rpcError(frame.error, pending.method));
    else if (pending.method === 'session/prompt' && frame.result?.stopReason === 'end_turn') {
      if (pending.completed) pending.finish(null, frame.result);
      else pending.result = frame.result;
    } else pending.finish(null, frame.result);
  }

  function requestRpc(method, params, signal, onPromptAccepted) {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      if (failure) throw failure;
      const id = nextId++;
      if (method === 'session/prompt') params._meta.promptId = promptId(id);
      const finish = (error, result) => {
        pending = null;
        signal?.removeEventListener('abort', abort);
        if (error) reject(error);
        else resolve(result);
      };
      const discard = () => {
        if (method === 'session/prompt') {
          send({ method: 'session/cancel', params: { sessionId } });
        }
        end(signal.reason === PAUSE_ABORT_REASON
          ? grokError('Grok ACP session discarded after a pause because cancelled turns can emit late updates', 'sessionEnded')
          : signal.reason);
      };
      const abort = () => discard();
      pending = { id, method, finish };
      signal?.addEventListener('abort', abort, { once: true });
      if (method !== 'session/prompt') {
        send({ id, method, params });
        return;
      }
      send({ id, method, params }, (err) => {
        if (pending?.id !== id) return;
        if (err) {
          scheduleStdinError(err);
          return;
        }
        onPromptAccepted?.();
      });
    });
  }

  function failOutputLimit(message, code) {
    end(grokError(message, code));
    void close().catch(() => {});
  }

  function processExitError(code, signal) {
    const detail = stderrTail.trim();
    const message = `Grok ACP process exited (${code ?? signal ?? 'signal'})${detail ? `: ${detail}` : ''}`;
    if (!sessionId && detail && UNSUPPORTED_FLAG_PATTERN.test(detail)) {
      return grokError(message, 'unsupported', { errorKey: 'bridge.status.grok.unsupportedFlag' });
    }
    return grokError(message, 'sessionEnded');
  }

  async function launch(signal) {
    signal?.throwIfAborted();
    if (!cli) {
      throw grokError(`Install the Grok Build CLI or set GROK_PATH. ${SUPPORT_HINT}`, 'notInstalled', {
        errorKey: 'bridge.status.grok.notInstalled',
      });
    }
    if (typeof protocol?.isTurnComplete !== 'function' || await protocol.supportsCli(cli, signal, run) !== true) {
      throw grokError(UNSUPPORTED, 'unsupported', {
        errorKey: 'bridge.status.grok.unsupported',
        errorParams: { version: SUPPORTED_VERSION },
      });
    }
    root = await mkdtemp(path.join(sessionRoot || os.tmpdir(), 'browser-bridge-grok-'));
    await writeFile(path.join(root, '.owner-pid'), String(process.pid));
    const { cwd, env, profile, hasApiKey, apiKeyDisabled } = await prepareGrok(root, cli.env);
    signal?.throwIfAborted();
    if (failure) throw failure;
    const args = ['--no-auto-update', '--disable-web-search', 'agent', '--no-leader', '--agent-profile', profile];
    if (model) args.push('--model', model);
    if (effort) args.push('--effort', effort);
    args.push('stdio');
    spawnedAt = Date.now();
    child = cli.spawn(args, { cwd, env });
    const lines = createBoundedLineReader({
      onLine,
      onLimitExceeded: () => failOutputLimit('Grok ACP stream record exceeded the line limit', 'lineLimitExceeded'),
    });
    child.stdout.on('data', (chunk) => {
      if (!failure) lines.push(chunk);
    });
    child.stdout.on('end', () => {
      if (!failure) lines.end();
    });
    child.stderr.setEncoding('utf8').on('data', (text) => {
      stderrTail = (stderrTail + text).slice(-STDERR_LIMIT);
    });
    const { promise: exitedPromise, resolve: resolveExited } = Promise.withResolvers();
    exited = exitedPromise;
    child.on('error', (error) => {
      end(error);
      if (!child.pid) resolveExited();
    });
    child.stdin.on('error', scheduleStdinError);
    child.once('exit', (code, signal) => {
      clearTimeout(stdinErrorTimer);
      stdinErrorTimer = null;
      if (!failure) exitTimer = setTimeout(() => end(processExitError(code, signal)), closeWaitMs);
    });
    child.once('close', (code, signal) => {
      clearTimers();
      end(processExitError(code, signal));
      resolveExited();
    });

    const init = await requestRpc('initialize', { protocolVersion: 1, clientCapabilities: {} }, signal);
    if (init?.protocolVersion !== 1) throw new Error('Grok does not support ACP protocol version 1');
    const methods = new Set((init.authMethods ?? []).map(({ id }) => id));
    const methodId = !apiKeyDisabled && methods.has('xai.api_key') && (hasApiKey || !methods.has('cached_token')) ? 'xai.api_key'
      : methods.has('cached_token') ? 'cached_token' : null;
    if (!methodId) throw grokError(LOGIN_HINT, 'notLoggedIn', { errorKey: 'bridge.status.grok.notLoggedIn' });
    await requestRpc('authenticate', { methodId, _meta: { headless: true } }, signal);
    const session = await requestRpc('session/new', { cwd, mcpServers: [] }, signal);
    if (typeof session?.sessionId !== 'string' || !session.sessionId) throw new Error('Grok did not return an ACP session ID');
    const tools = protocol.effectiveTools(session, observedTools.get(session.sessionId));
    observedTools.clear();
    if (!Array.isArray(tools)) {
      throw grokError(`Grok did not report an empty effective tool list. ${SUPPORT_HINT}`, 'unsupported', {
        errorKey: 'bridge.status.grok.toolsUnreported',
      });
    }
    if (tools.length !== 0) {
      throw grokError(`Grok did not confirm an empty effective tool list (${tools.length} active). ${SUPPORT_HINT}`, 'unsupported', {
        errorKey: 'bridge.status.grok.toolsNotEmpty',
        errorParams: { count: tools.length },
      });
    }
    sessionId = session.sessionId;
    const models = session.models?.availableModels ?? init._meta?.modelState?.availableModels;
    const availableModels = Array.isArray(models) ? models.map(({ modelId }) => modelId).filter((id) => typeof id === 'string' && id) : [];
    const currentModelId = typeof session.models?.currentModelId === 'string' && session.models.currentModelId
      ? session.models.currentModelId
      : undefined;
    return { availableModels, ...(currentModelId ? { defaultModel: currentModelId } : {}) };
  }

  async function release() {
    clearTimers();
    let processError = null;
    try {
      if (child) {
        child.stdin?.destroy();
        await (cliGroupCleanup.stop(child) ?? stopUnmanagedCliProcessTree(child, spawnedAt, { signal: 'SIGKILL' }));
        await waitForCliClose(exited, closeWaitMs);
      }
    } catch (error) {
      processError = error;
    } finally {
      child?.stdin?.destroy();
      child?.stdout?.destroy();
      child?.stderr?.destroy();
    }

    let rmError = null;
    if (root) {
      try {
        await rm(root, { recursive: true, force: true });
      } catch (error) {
        rmError = error;
      }
    }

    if (processError && rmError) {
      throw new AggregateError([processError, rmError], `${processError.message}; ${rmError.message}`);
    }
    if (processError) throw processError;
    if (rmError) throw rmError;
  }

  function start({ signal } = {}) {
    if (failure) return Promise.reject(failure);
    startPromise ??= launch(signal).catch((error) => {
      end(error);
      void close().catch(() => {});
      throw error;
    });
    return startPromise;
  }

  function close() {
    end(grokError('Grok ACP session closed', 'sessionEnded'));
    closePromise ??= (async () => {
      await startPromise?.catch(() => {});
      await release();
    })();
    return closePromise;
  }

  return {
    start,
    async request(prompt, { signal, onActivity, onPromptAccepted } = {}) {
      await start({ signal });
      signal?.throwIfAborted();
      if (turn) throw new Error('A Grok prompt is already running');
      turn = { text: '', reasoning: createReasoningBuffer(undefined, ''), onActivity };
      try {
        const result = await requestRpc('session/prompt', {
          sessionId,
          prompt: [{ type: 'text', text: prompt }],
          _meta: { verbatim: true },
        }, signal, onPromptAccepted);
        if (failure) throw failure;
        const meta = result?._meta;
        const usage = normalizeUsage(meta?.usage ?? meta, Boolean(meta?.usage));
        if (result?.stopReason !== 'end_turn') {
          const error = grokError(`Grok stopped the turn: ${result?.stopReason ?? 'missing stop reason'}`,
            result?.stopReason === 'cancelled' ? 'sessionEnded' : undefined);
          if (usage) error.usage = usage;
          throw error;
        }
        const response = { text: turn.text };
        const reasoning = turn.reasoning.flush();
        if (reasoning) response.reasoning = reasoning;
        if (usage) response.usage = usage;
        if (meta?.structuredOutput && typeof meta.structuredOutput === 'object') response.structuredOutput = meta.structuredOutput;
        return response;
      } catch (err) {
        if (signal?.aborted || closePromise) await close();
        throw err;
      } finally {
        turn = null;
      }
    },
    close,
  };
}

export function createGrokBackend(protocol) {
  return {
    supportsImages: false,
    createTransport: (options) => createTransport(options, protocol),
    async checkStatus({ cli, signal, run }) {
      if (!protocol) {
        return {
          installed: Boolean(cli),
          loggedIn: false,
          reason: 'unsupported',
          error: UNSUPPORTED,
          errorKey: 'bridge.status.grok.unsupported',
          errorParams: { version: SUPPORTED_VERSION },
        };
      }
      const transport = createTransport({ cli, run }, protocol);
      try {
        const timeoutSignal = AbortSignal.timeout(STATUS_TIMEOUT_MS);
        const startSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
        const { availableModels, defaultModel } = await transport.start({ signal: startSignal });
        return {
          installed: true,
          loggedIn: true,
          availableModels,
          ...(defaultModel ? { defaultModel } : {}),
        };
      } catch (error) {
        const code = error?.code;
        const reason = (error?.name === 'TimeoutError' || code === 'timeout') ? 'timeout'
          : ['notLoggedIn', 'unsupported'].includes(code) ? code
            : ['notInstalled', 'ENOENT', 'EACCES'].includes(code) ? 'notInstalled' : 'exited';
        return {
          installed: reason !== 'notInstalled',
          loggedIn: false,
          reason,
          error: error?.message,
          ...(error?.errorKey ? { errorKey: error.errorKey } : {}),
          ...(error?.errorParams ? { errorParams: error.errorParams } : {}),
        };
      } finally {
        await transport.close().catch((err) => {
          throw err?.code === 'cliCleanupFailed' ? err : cleanupError(err);
        });
      }
    },
  };
}

function promptId(requestId) {
  return `browser-bridge-${requestId}`;
}

const DEFAULT_PROTOCOL = {
  async supportsCli(cli, signal, run = (args, options) => runAgentProcess(cli, args, options)) {
    const cliPath = cli.path;
    const stats = cliPath ? await stat(cliPath).catch(() => null) : null;
    signal?.throwIfAborted();
    const cached = versionCache.get(cliPath);
    if (stats && cached?.mtimeMs === stats.mtimeMs && cached.size === stats.size) return cached.supported;
    versionCache.delete(cliPath);

    const { code, stdout } = await run(['--version'], { signal, cwd: os.tmpdir(), timeoutMs: 5_000 });
    signal?.throwIfAborted();
    if (code !== 0) return false;
    const supported = SUPPORTED_VERSION_SET.has(stdout.trim().replace(/ \[(?:stable|alpha)\]$/, ''));
    if (stats) {
      if (!versionCache.has(cliPath) && versionCache.size >= VERSION_CACHE_LIMIT) {
        versionCache.delete(versionCache.keys().next().value);
      }
      versionCache.set(cliPath, { mtimeMs: stats.mtimeMs, size: stats.size, supported });
    }
    return supported;
  },
  effectiveTools: (_session, observedTools) => observedTools,
  isTurnComplete: (frame, sessionId, requestId) => frame.id == null &&
    frame.method === '_x.ai/session/prompt_complete' && frame.params?.sessionId === sessionId &&
    frame.params?.promptId === promptId(requestId) && frame.params?.stopReason === 'end_turn',
};

export const grokBackend = createGrokBackend(DEFAULT_PROTOCOL);
