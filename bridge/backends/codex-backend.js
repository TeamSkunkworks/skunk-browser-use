import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { strictActionSchemaFor, strictPlanSchema } from './action-schema.js';
import { createAgentProcessScope, PAUSE_ABORT_REASON, runAgentProcess } from './agent-process.js';
import { CLI_GROUP_STOP_TIMEOUT_MS } from './cli-process-group.js';
import { createReasoningBuffer } from './cli-output-limits.js';
import { isCliAuthFailure, isCliSessionId } from './cli-session-validation.js';
import { classifyCliStatusError, cliNotInstalledStatus } from './cli-status-error.js';

const CODEX_AUTH_FAILURE = /\b(?:incorrect|missing) api key\b/i;
const MISSING_THREAD = /no (?:saved )?(?:session|thread) found|(?:session|thread|rollout path) not found/i;
const STATUS_TIMEOUT_MS = 15_000;
const STATUS_LOGIN_TIMEOUT_MS = 10_000;
const STATUS_HELP_TIMEOUT_MS = 5_000;
const STATUS_CATALOG_TIMEOUT_MS = 5_000;
const AUTH_STORES = new Set(['file', 'keyring', 'auto', 'ephemeral']);
const DISABLED_FEATURES = [
  'shell_tool', 'unified_exec', 'shell_snapshot', 'apps', 'plugins', 'hooks', 'view_image',
  'browser_use', 'computer_use', 'multi_agent', 'multi_agent_v2', 'skill_search', 'skill_mcp_dependency_install',
];
const rejectedApiKeys = new Map();
let outputSchemaCounter = 0;

function decodeCodexActionText(text) {
  let parsed;
  try { parsed = JSON.parse(text); } catch { return text; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return text;
  let decoded = false;
  const decode = (action) => {
    if (!action || typeof action !== 'object' || Array.isArray(action)) return;
    for (const key of Object.keys(action)) {
      if (action[key] === null) {
        delete action[key];
        decoded = true;
      }
    }
    if (typeof action.args === 'string' && action.args.trim()) {
      try {
        action.args = JSON.parse(action.args);
        decoded = true;
      } catch {}
    }
  };
  decode(parsed);
  if (Array.isArray(parsed.actions)) parsed.actions.forEach(decode);
  return decoded ? JSON.stringify(parsed) : text;
}
function advanceTomlState(line, state) {
  let activeQuote = state.multilineString;
  let arrayDepth = state.arrayDepth;
  for (let index = 0; index < line.length; index += 1) {
    if (activeQuote) {
      if (activeQuote === '"""' && line[index] === '\\') {
        index += 1;
      } else if (line.startsWith(activeQuote, index)) {
        const quote = activeQuote[0];
        activeQuote = '';
        index += 2;
        while (line[index + 1] === quote) index += 1;
      }
      continue;
    }
    if (line[index] === '#') break;
    if (line.startsWith('"""', index) || line.startsWith("'''", index)) {
      activeQuote = line.slice(index, index + 3);
      index += 2;
      continue;
    }
    if (line[index] === '"' || line[index] === "'") {
      const delimiter = line[index];
      for (index += 1; index < line.length; index += 1) {
        if (delimiter === '"' && line[index] === '\\') {
          index += 1;
        } else if (line[index] === delimiter) {
          break;
        }
      }
      continue;
    }
    if (line[index] === '[') arrayDepth += 1;
    else if (line[index] === ']' && arrayDepth > 0) arrayDepth -= 1;
  }
  state.multilineString = activeQuote;
  state.arrayDepth = arrayDepth;
}


function envValue(env, name) {
  if (process.platform !== 'win32' || Object.hasOwn(env, name)) return env[name];
  for (const key in env) {
    if (key.toUpperCase() === name) return env[key];
  }
}

async function resolveAuthStore(cli, { allowOsHomedir = cli.env === process.env } = {}) {
  const env = cli.env ?? {};
  const codexHomeOverride = envValue(env, 'CODEX_HOME');
  const configuredHome = typeof codexHomeOverride === 'string' ? codexHomeOverride.trim() : '';
  const home = envValue(env, 'HOME');
  const profile = envValue(env, 'USERPROFILE');
  const userHome = (process.platform === 'win32' ? profile || home : home || profile)
    || (allowOsHomedir ? os.homedir() : '');
  const codexHome = configuredHome || (userHome && path.join(userHome, '.codex'));
  if (!codexHome) return 'file';
  let config;
  try {
    config = await readFile(path.join(codexHome, 'config.toml'), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return 'file';
    throw error;
  }
  const tomlState = { multilineString: '', arrayDepth: 0 };
  for (const line of config.replace(/^\uFEFF/u, '').split(/\r?\n/u)) {
    if (tomlState.multilineString || tomlState.arrayDepth > 0) {
      advanceTomlState(line, tomlState);
      continue;
    }
    if (/^\s*\[{1,2}/u.test(line)) break;
    const assignment = /^\s*(?:cli_auth_credentials_store|"cli_auth_credentials_store"|'cli_auth_credentials_store')\s*=\s*(.*?)\s*(?:#.*)?$/u.exec(line);
    if (assignment) {
      const value = /^(?:"([^"]*)"|'([^']*)')$/u.exec(assignment[1]);
      const store = value?.[1] ?? value?.[2];
      if (!AUTH_STORES.has(store)) {
        throw new Error('Codex cli_auth_credentials_store must be file, keyring, auto, or ephemeral.');
      }
      return store;
    }
    advanceTomlState(line, tomlState);
  }
  return 'file';
}

function isolationArgs(authStore) {
  return [
    '-c', 'approval_policy="never"', '-c', 'web_search="disabled"',
    '-c', `cli_auth_credentials_store=${JSON.stringify(authStore)}`,
    '-c', 'project_root_markers=[]', '-c', 'project_doc_max_bytes=0',
    ...DISABLED_FEATURES.flatMap((feature) => ['-c', `features.${feature}=false`]),
    ...(process.platform === 'win32' ? ['-c', 'windows.sandbox="unelevated"'] : []),
  ];
}

function catalogConfigReason(layers) {
  if (!Array.isArray(layers) || !layers.length || !layers.every((layer) =>
    layer?.config && typeof layer.config === 'object' && !Array.isArray(layer.config))) {
    return 'unavailable';
  }
  if (layers.some(({ name, config }) =>
    (config.model_provider != null && config.model_provider !== 'openai') ||
    config.model_catalog_json != null || config.model_providers?.openai != null ||
    config.chatgpt_base_url != null || config.openai_base_url != null ||
    config.features?.api_key_model_discovery != null || config.features?.runtime_agent_instances != null ||
    config.profile != null || name?.profile != null ||
    (config.model != null && name?.type !== 'user'))) {
    return 'configuration';
  }
}

const rpcLine = (message) => `${JSON.stringify(message)}\n`;

function addCatalogPage(models, data) {
  if (!Array.isArray(data)) return false;
  for (const entry of data) {
    if (entry?.hidden === true && entry.isDefault === false) continue;
    const { model, hidden, isDefault, supportedReasoningEfforts } = entry ?? {};
    if (hidden !== false || typeof isDefault !== 'boolean' || typeof model !== 'string' ||
        !/^[\w./:-]+$/.test(model) || model === 'default' || models.has(model) ||
        !Array.isArray(supportedReasoningEfforts)) return false;
    const efforts = new Set();
    for (const option of supportedReasoningEfforts) {
      const effort = option?.reasoningEffort;
      if (typeof effort !== 'string' || !effort || /[\u0000-\u001F\u007F]/u.test(effort)) return false;
      if (effort !== 'default') efforts.add(effort);
    }
    models.set(model, { isDefault, efforts: [...efforts] });
  }
  return true;
}

function remainingTimeoutMs(deadlineAt, maxMs) {
  const remaining = deadlineAt - Date.now();
  return remaining <= 0 ? 0 : Math.min(maxMs, remaining);
}

function statusTimeoutError() {
  return Object.assign(new Error('CLI response timed out'), { code: 'timeout' });
}

async function readModelCatalog(cli, apiKey, authStore, { signal, run, deadlineAt } = {}) {
  const fallback = (modelCatalogReason) => ({ availableModels: [], modelCatalogReason });
  if (apiKey) return fallback('configuration');
  const timeoutMs = deadlineAt === undefined
    ? STATUS_CATALOG_TIMEOUT_MS
    : remainingTimeoutMs(deadlineAt, STATUS_CATALOG_TIMEOUT_MS);
  if (timeoutMs <= 0) return fallback('unavailable');

  const probeCli = {
    env: cli.env,
    spawn(args, options) {
      return cli.spawn(args, {
        ...options, env: { ...options.env, CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED: '1' },
      });
    },
  };
  const models = new Map();
  const cursors = new Set();
  let expectedId = 0;
  let catalog;
  try {
    const exec = run || ((args, opts) => runAgentProcess(probeCli, args, { ...opts, backend: 'codex' }));
    const { code } = await exec([
      'app-server', '--listen', 'stdio://', '--strict-config', ...isolationArgs(authStore),
      '-c', 'sandbox_mode="read-only"', '-c', 'model_provider="openai"', '-c', 'analytics.enabled=false',
      '-c', 'features.remote_control=false', '-c', 'notify=[]', '-c', 'allow_login_shell=false',
      '-c', 'features.login_shell_package_path=false', '-c', 'features.mcp_lazy_stdio_startup=true',
      '-c', 'features.code_mode=false', '-c', 'features.code_mode_host=false',
    ], {
      cli: probeCli, cwd: os.tmpdir(), keepStdinOpen: true, signal, timeoutMs,
      input: rpcLine({
        id: 0, method: 'initialize', params: { clientInfo: { name: 'skunk_browser_use', version: '1.0.0' } },
      }),
      onLine(line, stdin) {
        let reply;
        try { reply = JSON.parse(line); } catch { return; }
        if (expectedId === undefined || reply?.id !== expectedId || reply.method != null) return;
        const { result, error } = reply;
        const sendRequest = (method, params) => {
          expectedId += 1;
          stdin.write(rpcLine({ id: expectedId, method, params }));
        };
        if (error == null && result && typeof result === 'object' && !Array.isArray(result)) {
          if (expectedId === 0) {
            stdin.write(rpcLine({ method: 'initialized', params: {} }));
            sendRequest('config/read', { includeLayers: true });
            return;
          }
          if (expectedId === 1) {
            const reason = catalogConfigReason(result.layers);
            if (!reason) {
              sendRequest('model/list', { includeHidden: false });
              return;
            }
            catalog = fallback(reason);
          } else if (addCatalogPage(models, result.data)) {
            const cursor = result.nextCursor;
            if (typeof cursor === 'string' && cursor && !cursors.has(cursor)) {
              cursors.add(cursor);
              sendRequest('model/list', { cursor, includeHidden: false });
              return;
            }
            if (cursor === null) {
              const defaults = [...models].filter(([, model]) => model.isDefault);
              if (defaults.length === 1) {
                catalog = {
                  availableModels: [...models.keys()],
                  defaultModel: defaults[0][0],
                  modelEfforts: Object.fromEntries([...models].map(([model, { efforts }]) => [model, efforts])),
                };
              }
            }
          }
        }
        expectedId = undefined;
        stdin.end();
      },
    });
    if (code === 0 && catalog) return catalog;
  } catch (err) {
    if (err?.code === 'cliCleanupFailed') throw err;
    signal?.throwIfAborted();
  }
  signal?.throwIfAborted();
  return fallback('unavailable');
}

function hashApiKey(apiKey) {
  return createHash('sha256').update(apiKey).digest('hex');
}

function invalidateStatus() {
  rejectedApiKeys.clear();
}

async function checkStatus({ cli, signal, run, force = false, timeoutMs = STATUS_TIMEOUT_MS }) {
  if (!cli) {
    return cliNotInstalledStatus({
      error: 'Install Codex CLI or set CODEX_PATH.',
      errorKey: 'bridge.status.codex.notInstalled',
    });
  }
  if (force) rejectedApiKeys.delete(cli.path);
  const apiKey = envValue(cli.env ?? {}, 'CODEX_API_KEY')?.trim();
  const rejectedKeyHash = rejectedApiKeys.get(cli.path);
  if (apiKey && rejectedKeyHash && hashApiKey(apiKey) === rejectedKeyHash) {
    return {
      installed: true,
      loggedIn: false,
      reason: 'notLoggedIn',
      error: 'Codex rejected CODEX_API_KEY. Replace or unset it.',
      errorKey: 'bridge.status.codex.apiKeyRejected',
    };
  }
  const deadlineAt = Date.now() + Math.max(0, timeoutMs - CLI_GROUP_STOP_TIMEOUT_MS);
  const scopedCli = cli.env === process.env ? { ...cli, env: { ...cli.env } } : cli;
  const exec = run || ((args, opts) => runAgentProcess(opts?.cli || scopedCli, args, { ...opts, backend: 'codex' }));
  const runStep = (args, maxMs) => {
    const stepTimeoutMs = remainingTimeoutMs(deadlineAt, maxMs);
    if (stepTimeoutMs <= 0) throw statusTimeoutError();
    return exec(args, { cli: scopedCli, signal, timeoutMs: stepTimeoutMs });
  };
  try {
    const authStore = await resolveAuthStore(scopedCli, { allowOsHomedir: cli.env === process.env });
    const authStoreOverride = `cli_auth_credentials_store=${JSON.stringify(authStore)}`;
    const { code, stdout, stderr } = await runStep(['-c', authStoreOverride, 'login', 'status'], STATUS_LOGIN_TIMEOUT_MS);
    const status = `${stdout}\n${stderr}`;
    if (code === 0 || (code === 1 && apiKey && /not logged in/i.test(status))) {
      const hasFlag = (helpStdout, flag) => new RegExp(`^\\s+--${flag}(?=\\s|$)`, 'm').test(helpStdout);
      const incompatible = {
        installed: true, loggedIn: false, reason: 'incompatible',
        error: 'Update Codex CLI to a version with --ignore-user-config, --ignore-rules, and --output-schema.',
        errorKey: 'bridge.status.codex.incompatible',
      };
      const help = await runStep(['exec', '--help'], STATUS_HELP_TIMEOUT_MS);
      if (help.code !== 0 || !['ignore-user-config', 'ignore-rules', 'output-schema'].every((flag) => hasFlag(help.stdout, flag))) {
        return incompatible;
      }
      const resumeHelp = await runStep(['exec', 'resume', '--help'], STATUS_HELP_TIMEOUT_MS);
      if (resumeHelp.code !== 0 || !hasFlag(resumeHelp.stdout, 'output-schema')) {
        return incompatible;
      }
      return { installed: true, loggedIn: true, ...(await readModelCatalog(scopedCli, apiKey, authStore, { signal, run, deadlineAt })) };
    }
    if (isCliAuthFailure(status, CODEX_AUTH_FAILURE)) {
      return {
        installed: true,
        loggedIn: false,
        reason: 'notLoggedIn',
        error: 'Run codex login or set CODEX_API_KEY.',
        errorKey: 'bridge.status.codex.notLoggedIn',
      };
    }
    return {
      installed: true,
      loggedIn: false,
      reason: 'exited',
      error: 'Codex login status could not be determined.',
      errorKey: 'bridge.status.codex.unknownStatus',
    };
  } catch (err) {
    if (err?.code === 'cliCleanupFailed') throw err;
    signal?.throwIfAborted();
    return classifyCliStatusError(err, {
      error: 'Codex CLI could not be launched.',
      errorKey: 'bridge.status.codex.launchFailed',
    });
  }
}

function turnUsage(snapshot, previous) {
  if (!snapshot) return undefined;
  const usage = {};
  const delta = (source) => {
    const current = snapshot[source];
    if (!Number.isSafeInteger(current) || current < 0) return undefined;
    if (!previous) return current;
    const baseline = previous[source];
    if (!Number.isSafeInteger(baseline) || baseline < 0) return undefined;
    if (current < baseline) return null;
    return current - baseline;
  };
  const input = delta('input_tokens');
  if (input === null) return undefined;
  for (const [key, source] of [
    ['outputTokens', 'output_tokens'],
    ['thinkingTokens', 'reasoning_output_tokens'],
    ['cacheReadTokens', 'cached_input_tokens'],
    ['cacheWriteTokens', 'cache_write_input_tokens'],
  ]) {
    const value = delta(source);
    if (value === null) return undefined;
    if (value !== undefined) usage[key] = value;
  }
  if (input !== undefined) {
    usage.inputTokens = input;
    usage.totalInputTokens = input;
  }
  if (input !== undefined && Number.isSafeInteger(usage.cacheReadTokens) && Number.isSafeInteger(usage.cacheWriteTokens)) {
    const uncachedInput = input - usage.cacheReadTokens - usage.cacheWriteTokens;
    if (uncachedInput >= 0) usage.uncachedInputTokens = uncachedInput;
  }
  if (input !== undefined && usage.outputTokens !== undefined) usage.totalTokens = input + usage.outputTokens;
  return Object.keys(usage).length ? usage : undefined;
}

async function createTransport({ cli, cwd, model, effort, scope, mcpAllowedHosts }) {
  const scopedCli = cli.env === process.env ? { ...cli, env: { ...cli.env } } : cli;
  const authStore = await resolveAuthStore(scopedCli, { allowOsHomedir: cli.env === process.env });
  const processScope = createAgentProcessScope(scopedCli, cwd, 'codex');
  const apiKey = envValue(scopedCli.env ?? {}, 'CODEX_API_KEY')?.trim();
  const apiKeyHash = apiKey && hashApiKey(apiKey);
  const baseArgs = [
    'exec', '--json', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules', '--sandbox', 'read-only', ...isolationArgs(authStore),
  ];
  if (model) baseArgs.push(`--model=${model}`);
  if (effort) baseArgs.push('-c', `model_reasoning_effort=${JSON.stringify(effort)}`);
  let actionSchemaFile = null;
  let planSchemaFile = null;
  if (cwd) {
    const outputSchemaId = `${process.pid}-${++outputSchemaCounter}`;
    actionSchemaFile = `codex-action-schema-${outputSchemaId}.json`;
    planSchemaFile = `codex-plan-schema-${outputSchemaId}.json`;
    let failed = false;
    try {
      const results = await Promise.allSettled([
        writeFile(path.join(cwd, actionSchemaFile), JSON.stringify(strictActionSchemaFor(scope, mcpAllowedHosts)), 'utf8'),
        writeFile(path.join(cwd, planSchemaFile), JSON.stringify(strictPlanSchema()), 'utf8'),
      ]);
      failed = results.some((result) => result.status === 'rejected');
    } catch {
      failed = true;
    }
    if (failed) {
      await Promise.all([actionSchemaFile, planSchemaFile].map((file) => (
        file ? rm(path.join(cwd, file), { force: true }).catch(() => {}) : undefined
      )));
      actionSchemaFile = null;
      planSchemaFile = null;
    }
  }
  let threadId;
  let previousUsage;
  let usageGap = false;
  let pausedThread = false;
  let pausedUsageUnknown = false;

  return {
    async request(prompt, { signal, onActivity, onReady, onPromptAccepted, imagePaths = [], planOnly = false } = {}) {
      const requestSignal = signal ? AbortSignal.any([processScope.signal, signal]) : processScope.signal;
      requestSignal.throwIfAborted();
      const args = [...baseArgs];
      if (threadId) args.push('resume', threadId);
      const outputSchemaFile = planOnly ? planSchemaFile : actionSchemaFile;
      if (outputSchemaFile) args.push('--output-schema', outputSchemaFile);
      for (const imagePath of imagePaths) {
        const relative = path.relative(cwd, imagePath);
        if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
          throw new Error('Codex image paths must be inside the session directory.');
        }
        if (relative.includes(',')) throw new Error('Codex image paths cannot contain commas.');
        args.push('--image', relative);
      }
      const reasoning = createReasoningBuffer();
      let text = '';
      let startedId;
      let turnStarted = false;
      let completed;
      let failure;
      let streamError;
      try {
        const { code, stderr } = await processScope.run(args, {
          signal: requestSignal, input: prompt,
          onLine(line) {
            let event;
            try { event = JSON.parse(line); } catch { return; }
            if (typeof event?.type !== 'string') return;
            onActivity?.();
            switch (event.type) {
              case 'thread.started':
                startedId = event.thread_id;
                if (isCliSessionId(startedId) && (!threadId || threadId === startedId)) onReady?.();
                break;
              case 'item.started':
              case 'item.updated':
              case 'item.completed': {
                const { type, text: itemText, message } = event.item ?? {};
                if (event.type === 'item.completed' && type === 'error' && typeof message === 'string') {
                  console.warn('[Bridge][Codex] Warning:', message);
                  break;
                }
                if (type !== 'agent_message' && type !== 'reasoning') {
                  threadId = undefined;
                  throw new Error('Codex emitted an unexpected item in the isolated session.');
                }
                if (event.type === 'item.completed' && typeof itemText === 'string') {
                  if (type === 'agent_message') text = itemText;
                  else reasoning.push(itemText);
                }
                break;
              }
              case 'turn.started':
                turnStarted = true;
                onPromptAccepted?.();
                break;
              case 'turn.completed': completed = event; break;
              case 'turn.failed': failure = event.error?.message ?? 'Codex turn failed.'; break;
              case 'error': streamError = event.message; break;
            }
          },
        });
        if (code !== 0 || failure || !completed) {
          const message = failure || streamError || stderr.trim() || 'Codex exited before completing the turn.';
          const error = new Error(message);
          if (isCliAuthFailure(message, CODEX_AUTH_FAILURE)) {
            if (apiKeyHash) rejectedApiKeys.set(cli.path, apiKeyHash);
            error.code = 'notLoggedIn';
          } else if (MISSING_THREAD.test(message) && !pausedThread) error.code = 'sessionEnded';
          throw error;
        }
        if (!isCliSessionId(startedId) || (threadId && startedId !== threadId)) {
          const error = new Error('Codex did not return the expected thread ID.');
          if (!pausedThread) error.code = 'sessionEnded';
          throw error;
        }
        if (apiKeyHash && rejectedApiKeys.get(cli.path) === apiKeyHash) rejectedApiKeys.delete(cli.path);
        const usage = pausedUsageUnknown ? undefined : turnUsage(completed.usage, previousUsage);
        pausedThread = false;
        if (completed.usage) {
          if (usageGap && usage) {
            usage.incomplete = true;
            if (usage.totalTokens !== undefined) usage.minimumTotalTokens = usage.totalTokens;
          }
          usageGap = false;
          pausedUsageUnknown = false;
          previousUsage = completed.usage;
        } else if (previousUsage) {
          usageGap = true;
        }
        threadId = startedId;
        return { text: planOnly ? text : decodeCodexActionText(text), usage, reasoning: reasoning.flush() || undefined };
      } catch (err) {
        if (err === PAUSE_ABORT_REASON) {
          if (!threadId && isCliSessionId(startedId)) threadId = startedId;
          pausedThread = Boolean(threadId);
          if (pausedThread && startedId === threadId) {
            if (completed?.usage && !failure) {
              previousUsage = completed.usage;
              usageGap = false;
              pausedUsageUnknown = false;
            } else if (turnStarted) {
              pausedUsageUnknown = true;
            }
          }
        } else if (!pausedThread && err.code !== 'previousProcessPending') {
          previousUsage = undefined;
          usageGap = false;
        }
        throw err;
      }
    },
    close() {
      return processScope.close(Object.assign(new Error('Codex transport is closed.'), { code: 'sessionEnded' })).finally(() => Promise.all(
        [actionSchemaFile, planSchemaFile].map((file) => (
          file && cwd ? rm(path.join(cwd, file), { force: true }).catch(() => {}) : undefined
        )),
      ));
    },
  };
}

export const codexBackend = { supportsImages: true, checkStatus, createTransport, invalidateStatus };
