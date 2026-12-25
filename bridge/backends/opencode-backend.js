import { createAgentProcessScope, runAgentProcess } from './agent-process.js';
import { createReasoningBuffer } from './cli-output-limits.js';
import { isCliAuthFailure, isCliSessionId } from './cli-session-validation.js';
import { classifyCliStatusError, cliNotInstalledStatus } from './cli-status-error.js';
import { addUsage } from './session-usage.js';

const OPENCODE_AUTH_FAILURE = /\b(?:not logged in|please (?:run )?opencode auth login|unauthorized|invalid api key|missing api key|authentication failed|no credentials)\b/i;
const MISSING_SESSION = /session\s+not found|session id\s+not found|no (?:saved )?session found/i;
const MODEL_LINE_PATTERN = /^[A-Za-z0-9._:/#-]+$/;
const OPENCODE_SESSION_ID = /^ses_[A-Za-z0-9_-]{6,128}$/;
const BRIDGE_AGENT = 'browser-bridge-text';
const UNSUPPORTED = 'The browser bridge requires OpenCode 2.5.1 or later in the 2.x series.';
const ISOLATION_CONFIG = JSON.stringify({
  agents: {
    [BRIDGE_AGENT]: {
      mode: 'primary',
      description: 'Text-only browser bridge',
      permissions: [{ action: '*', resource: '*', effect: 'deny' }],
    },
  },
  policies: ['tool.use', 'mcp.use', 'skill.use', 'plugin.use', 'websearch.use']
    .map((action) => ({ action, resource: '*', effect: 'deny' })),
});

function isOpencodeSessionId(id) {
  return isCliSessionId(id) || (typeof id === 'string' && OPENCODE_SESSION_ID.test(id));
}

function tokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function normalizeUsage(tokens) {
  if (!tokens || typeof tokens !== 'object') return undefined;
  const input = tokenCount(tokens.input);
  const output = tokenCount(tokens.output);
  const reasoning = tokenCount(tokens.reasoning);
  const cacheRead = tokenCount(tokens.cache?.read);
  const cacheWrite = tokenCount(tokens.cache?.write);
  const usage = {};
  if (input !== undefined) usage.inputTokens = input;
  if (output !== undefined) usage.outputTokens = output;
  if (reasoning !== undefined) usage.thinkingTokens = reasoning;
  if (cacheRead !== undefined) usage.cacheReadTokens = cacheRead;
  if (cacheWrite !== undefined) usage.cacheWriteTokens = cacheWrite;
  const total = input !== undefined && output !== undefined
    ? input + output + (reasoning ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0)
    : undefined;
  if (Number.isSafeInteger(total)) usage.totalTokens = total;
  if (!Object.keys(usage).length) return undefined;
  if (usage.totalTokens === undefined) usage.incomplete = true;
  return usage;
}

function parseModels(stdout) {
  const seen = new Set();
  for (const raw of String(stdout ?? '').split(/\r?\n/u)) {
    const line = raw.trim();
    if (!line || !MODEL_LINE_PATTERN.test(line) || line === 'default') continue;
    seen.add(line);
  }
  return [...seen];
}

function hasCredential(stdout) {
  let integrations;
  try { integrations = JSON.parse(stdout); } catch { return false; }
  return Array.isArray(integrations) && integrations.some((integration) =>
    Array.isArray(integration?.connections) && integration.connections.some((connection) =>
      connection?.type === 'credential' || connection?.type === 'env'));
}

function supportedVersion({ code, stdout }) {
  const match = /^v?(2)\.(\d+)\.(\d+)$/.exec(stdout.trim().replace(/^opencode /, ''));
  return code === 0 && match && (Number(match[2]) > 5 || (Number(match[2]) === 5 && Number(match[3]) >= 1))
    ? match.slice(1).join('.')
    : undefined;
}

function modelArg(model, effort) {
  if (!model) return undefined;
  if (!effort || model.includes('#')) return model;
  return `${model}#${effort}`;
}

async function checkStatus({ cli, signal, run }) {
  if (!cli) {
    return cliNotInstalledStatus({
      error: 'Install OpenCode CLI or set OPENCODE_PATH.',
      errorKey: 'bridge.status.opencode.notInstalled',
    });
  }
  const exec = run || ((args, opts) => runAgentProcess(cli, args, { ...opts, backend: 'opencode' }));
  try {
    signal?.throwIfAborted();
    const cliVersion = supportedVersion(await exec(['--version'], { signal, timeoutMs: 5_000 }));
    signal?.throwIfAborted();
    if (!cliVersion) {
      return {
        installed: true,
        loggedIn: false,
        reason: 'incompatible',
        error: UNSUPPORTED,
        errorKey: 'bridge.status.opencode.incompatible',
      };
    }
    const auth = await exec(['auth', 'list', '--format', 'json', '--standalone'], { signal, timeoutMs: 10_000 });
    signal?.throwIfAborted();
    if (auth.code !== 0 && !isCliAuthFailure(auth.stderr, OPENCODE_AUTH_FAILURE)) {
      throw new Error(auth.stderr.trim() || 'OpenCode authentication status could not be determined.');
    }
    if (auth.code !== 0 || !hasCredential(auth.stdout)) {
      return {
        installed: true,
        loggedIn: false,
        reason: 'notLoggedIn',
        error: 'Run opencode auth login or configure a provider API key.',
        errorKey: 'bridge.status.opencode.notLoggedIn',
      };
    }
    const modelsResult = await exec(['models', '--standalone'], { signal, timeoutMs: 5_000 }).catch((err) => {
      signal?.throwIfAborted();
      if (err?.name === 'AbortError' || err?.code === 'cliCleanupFailed') throw err;
      return { code: 1, stdout: '' };
    });
    signal?.throwIfAborted();
    const availableModels = modelsResult.code === 0 ? parseModels(modelsResult.stdout) : [];
    return {
      installed: true,
      loggedIn: true,
      cliVersion,
      availableModels,
    };
  } catch (err) {
    signal?.throwIfAborted();
    if (err?.name === 'AbortError' || err?.code === 'cliCleanupFailed') throw err;
    return classifyCliStatusError(err, {
      error: 'OpenCode CLI could not be launched.',
      errorKey: 'bridge.status.opencode.launchFailed',
    });
  }
}

function createTransport({ cli, cwd, model, effort }) {
  const env = { ...cli.env };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'OPENCODE_CONFIG_CONTENT') delete env[key];
  }
  env.OPENCODE_CONFIG_CONTENT = ISOLATION_CONFIG;
  const processScope = createAgentProcessScope({ ...cli, env }, cwd, 'opencode');
  const baseArgs = ['run', '--format', 'json', '--standalone', '--archived', '--thinking', '--agent', BRIDGE_AGENT];
  const selectedModel = modelArg(model, effort);
  if (selectedModel) baseArgs.push('--model', selectedModel);
  let sessionId;
  let versionChecked = false;

  function rejectIsolation(message) {
    sessionId = undefined;
    throw new Error(`OpenCode ${message}`);
  }

  return {
    async request(prompt, { signal, onActivity, onReady, onPromptAccepted } = {}) {
      const requestSignal = signal ? AbortSignal.any([processScope.signal, signal]) : processScope.signal;
      requestSignal.throwIfAborted();
      if (!versionChecked) {
        const version = await processScope.run(['--version'], { signal: requestSignal, timeoutMs: 5_000 });
        if (!supportedVersion(version)) throw Object.assign(new Error(UNSUPPORTED), { code: 'unsupported' });
        versionChecked = true;
      }
      const args = [...baseArgs];
      if (sessionId) args.push('--session', sessionId);
      const reasoning = createReasoningBuffer();
      let text = '';
      let usage;
      let failure;
      let reportedSessionId = false;
      let promptAccepted = false;
      const acceptPrompt = () => {
        if (promptAccepted) return;
        promptAccepted = true;
        onPromptAccepted?.();
      };
      const { code, stderr } = await processScope.run(args, {
        signal: requestSignal,
        input: prompt,
        onLine(line) {
          let event;
          try { event = JSON.parse(line); } catch { return; }
          if (!event || typeof event !== 'object') return;
          onActivity?.();
          const reportedSession = event.sessionID ?? event.part?.sessionID;
          if (isOpencodeSessionId(reportedSession)) {
            if (sessionId && sessionId !== reportedSession) {
              rejectIsolation('reported a different session ID after resume.');
            }
            sessionId = reportedSession;
            if (!reportedSessionId) onReady?.();
            reportedSessionId = true;
          }
          const part = event.part;
          const eventType = event.type;
          const partType = part?.type;
          if (eventType === 'tool_use' || partType === 'tool' || partType === 'tool-call' || partType === 'tool-result') {
            rejectIsolation('emitted a tool event in the isolated session.');
          }
          if (eventType === 'text' || partType === 'text') {
            const chunk = typeof part?.text === 'string' ? part.text : typeof event.text === 'string' ? event.text : '';
            if (chunk) {
              acceptPrompt();
              text += chunk;
            }
          }
          if (eventType === 'reasoning' || partType === 'reasoning') {
            const thought = typeof part?.text === 'string' ? part.text : typeof event.text === 'string' ? event.text : '';
            if (thought) {
              acceptPrompt();
              reasoning.push(thought);
            }
          }
          if (eventType === 'step_finish' || partType === 'step-finish') {
            acceptPrompt();
            const parsedUsage = normalizeUsage(part?.tokens ?? event.tokens);
            if (parsedUsage) usage = addUsage(usage, parsedUsage);
          }
          if (eventType === 'error') {
            failure = event.error?.data?.message || event.error?.message || event.message || 'OpenCode turn failed.';
          }
        },
      });
      if (code !== 0 || failure || !reportedSessionId || !text.trim()) {
        const message = failure || (code !== 0
          ? stderr.trim() || 'OpenCode exited before completing the turn.'
          : !reportedSessionId ? 'OpenCode did not report a session ID.' : 'OpenCode returned an empty response.');
        const error = new Error(message);
        if (usage) error.usage = usage;
        if (isCliAuthFailure(message, OPENCODE_AUTH_FAILURE)) error.code = 'notLoggedIn';
        else if (MISSING_SESSION.test(message)) error.code = 'sessionEnded';
        throw error;
      }
      return {
        text,
        usage,
        reasoning: reasoning.flush() || undefined,
      };
    },
    close() {
      return processScope.close(Object.assign(new Error('OpenCode transport is closed.'), { code: 'sessionEnded' }));
    },
  };
}

export const opencodeBackend = { supportsImages: false, checkStatus, createTransport };
