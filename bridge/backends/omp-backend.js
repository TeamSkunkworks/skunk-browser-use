import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createAgentProcessScope, runAgentProcess } from './agent-process.js';
import { createReasoningBuffer, STREAM_LINE_LIMIT } from './cli-output-limits.js';
import { isCliAuthFailure, isCliSessionId } from './cli-session-validation.js';
import { classifyCliStatusError, cliNotInstalledStatus } from './cli-status-error.js';
import { addUsage } from './session-usage.js';

const OMP_AUTH_FAILURE = /\b(?:not logged in|please (?:run )?omp login|use \/login|unauthorized|invalid api key|missing api key|no api key found|no default model selected|api key environment variable|authentication failed|no credentials|no models available)\b/i;
const MISSING_SESSION = /session(?:\s+id)?\s+(?:"[^"]+"\s+)?not found|no (?:saved )?session found/i;
const LOGIN_HINT = 'Run omp login or configure a provider API key.';
const UNSUPPORTED = 'The installed OMP CLI version could not be verified.';
const ISOLATION_ARGS = [
  '--no-tools',
  '--no-lsp',
  '--no-pty',
  '--no-extensions',
  '--no-skills',
  '--no-rules',
  '--no-context-files',
  '--no-title',
  '--no-prewalk',
];

function tokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const input = tokenCount(raw.input);
  const output = tokenCount(raw.output);
  const reasoning = tokenCount(raw.reasoningTokens);
  const cacheRead = tokenCount(raw.cacheRead);
  const cacheWrite = tokenCount(raw.cacheWrite);
  const usage = {};
  if (input !== undefined) usage.inputTokens = input;
  if (output !== undefined) usage.outputTokens = output;
  if (reasoning !== undefined) usage.thinkingTokens = reasoning;
  if (cacheRead !== undefined) usage.cacheReadTokens = cacheRead;
  if (cacheWrite !== undefined) usage.cacheWriteTokens = cacheWrite;
  const reportedTotal = tokenCount(raw.totalTokens);
  const computedTotal = input !== undefined && output !== undefined
    ? input + output + (cacheRead ?? 0) + (cacheWrite ?? 0)
    : undefined;
  const total = reportedTotal ?? computedTotal;
  if (Number.isSafeInteger(total)) usage.totalTokens = total;
  if (!Object.keys(usage).length) return undefined;
  if (usage.totalTokens === undefined) usage.incomplete = true;
  return usage;
}

function supportedVersion({ code, stdout }) {
  const match = /^omp(?:\/|\s+v?)(\d+)\.(\d+)\.(\d+)(?:[-+\s]|$)/i.exec(String(stdout ?? '').trim());
  return code === 0 && match ? match.slice(1).join('.') : undefined;
}

function parseModels(stdout) {
  let parsed;
  try { parsed = JSON.parse(String(stdout ?? '')); } catch { return undefined; }
  if (!Array.isArray(parsed?.models)) return undefined;
  const items = parsed.models;
  const seen = new Set();
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (item.kind && item.kind !== 'chat') continue;
    const selector = typeof item.selector === 'string' && item.selector.trim()
      ? item.selector.trim()
      : typeof item.provider === 'string' && item.provider.trim() && typeof item.id === 'string' && item.id.trim()
        ? `${item.provider.trim()}/${item.id.trim()}`
        : typeof item.id === 'string' && item.id.trim()
          ? item.id.trim()
          : '';
    if (!selector || selector === 'default') continue;
    seen.add(selector);
  }
  return [...seen];
}

function thinkingArg(effort) {
  if (!effort) return undefined;
  return effort === 'none' ? 'off' : effort;
}

function hasToolBlock(content) {
  return Array.isArray(content) && content.some((block) => block?.type === 'toolCall' || block?.type === 'tool_use');
}

async function checkStatus({ cli, signal, run }) {
  if (!cli) {
    return cliNotInstalledStatus({
      error: 'Install OMP CLI or set OMP_PATH.',
      errorKey: 'bridge.status.omp.notInstalled',
    });
  }
  const exec = run || ((args, opts) => runAgentProcess(cli, args, { ...opts, backend: 'omp' }));
  try {
    signal?.throwIfAborted();
    const version = await exec(['--version'], { signal, timeoutMs: 5_000 });
    signal?.throwIfAborted();
    if (version.code !== 0) {
      return {
        installed: true,
        loggedIn: false,
        reason: 'exited',
        error: version.stderr.trim() || 'OMP CLI could not be launched.',
        errorKey: 'bridge.status.omp.launchFailed',
      };
    }
    const cliVersion = supportedVersion(version);
    if (!cliVersion) {
      return {
        installed: true,
        loggedIn: false,
        reason: 'incompatible',
        error: UNSUPPORTED,
        errorKey: 'bridge.status.omp.incompatible',
      };
    }
    const modelsResult = await exec(['models', '--json', '--no-extensions'], { signal, timeoutMs: 15_000 });
    signal?.throwIfAborted();
    if (modelsResult.code !== 0) {
      if (isCliAuthFailure(modelsResult.stderr, OMP_AUTH_FAILURE)) {
        return {
          installed: true,
          loggedIn: false,
          cliVersion,
          reason: 'notLoggedIn',
          error: LOGIN_HINT,
          errorKey: 'bridge.status.omp.notLoggedIn',
        };
      }
      throw new Error(modelsResult.stderr.trim() || 'OMP could not list models.');
    }
    const availableModels = parseModels(modelsResult.stdout);
    if (!availableModels) {
      return {
        installed: true,
        loggedIn: false,
        cliVersion,
        reason: 'exited',
        error: 'OMP returned invalid JSON while listing models.',
        errorKey: 'bridge.status.omp.launchFailed',
      };
    }
    if (!availableModels.length) {
      return {
        installed: true,
        loggedIn: false,
        cliVersion,
        reason: 'notLoggedIn',
        error: LOGIN_HINT,
        errorKey: 'bridge.status.omp.notLoggedIn',
      };
    }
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
      error: 'OMP CLI could not be launched.',
      errorKey: 'bridge.status.omp.launchFailed',
    });
  }
}

async function createTransport({ cli, cwd = os.tmpdir(), model, effort }) {
  const sessionDir = await mkdtemp(path.join(cwd, 'omp-sessions-'));
  let processScope;
  try {
    processScope = createAgentProcessScope(cli, cwd, 'omp');
  } catch (err) {
    await rm(sessionDir, { recursive: true, force: true });
    throw err;
  }
  const baseArgs = ['-p', '--mode=json', '--session-dir', sessionDir, '--cwd', cwd, ...ISOLATION_ARGS];
  if (model) baseArgs.push('--model', model);
  const thinking = thinkingArg(effort);
  if (thinking) baseArgs.push('--thinking', thinking);
  let sessionId;
  let versionChecked = false;

  function rejectIsolation(message) {
    sessionId = undefined;
    throw new Error(`OMP ${message}`);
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
      if (sessionId) args.push('--resume', sessionId);
      const reasoning = createReasoningBuffer(undefined, '');
      let text = '';
      let usage;
      let failure;
      let reportedSessionId = false;
      let promptAccepted = false;
      let sawThinkingDelta = false;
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
          if (event.type === 'session' && isCliSessionId(event.id)) {
            if (sessionId && sessionId !== event.id) {
              rejectIsolation('reported a different session ID after resume.');
            }
            sessionId = event.id;
            if (!reportedSessionId) onReady?.();
            reportedSessionId = true;
            return;
          }
          if (event.type === 'tool_execution_start' || event.type === 'tool_execution_update' || event.type === 'tool_execution_end') {
            rejectIsolation('emitted a tool event in the isolated session.');
          }
          if (event.type === 'message_start' && event.message?.role === 'user') {
            acceptPrompt();
            return;
          }
          if (event.type === 'message_update') {
            const update = event.assistantMessageEvent;
            if (typeof update?.type === 'string' && update.type.startsWith('toolcall_')) {
              rejectIsolation('emitted a tool event in the isolated session.');
            }
            if (update?.type === 'text_delta' && typeof update.delta === 'string' && update.delta) {
              acceptPrompt();
            } else if (update?.type === 'thinking_delta' && typeof update.delta === 'string' && update.delta) {
              acceptPrompt();
              sawThinkingDelta = true;
              reasoning.push(update.delta);
            }
            return;
          }
          if (event.type === 'message_end') {
            if (hasToolBlock(event.message?.content)) {
              rejectIsolation('emitted a tool event in the isolated session.');
            }
            return;
          }
          if (event.type === 'turn_end') {
            if (hasToolBlock(event.message?.content) || (Array.isArray(event.toolResults) && event.toolResults.length > 0)) {
              rejectIsolation('emitted a tool event in the isolated session.');
            }
            const message = event.message;
            if (message?.role === 'assistant') {
              acceptPrompt();
              if (message.stopReason === 'error' || message.stopReason === 'aborted') {
                failure = typeof message.errorMessage === 'string' && message.errorMessage.trim()
                  ? message.errorMessage.trim()
                  : 'OMP turn failed.';
              }
              if (Array.isArray(message.content)) {
                let wroteFallbackThinking = false;
                for (const block of message.content) {
                  if (block?.type === 'text' && typeof block.text === 'string' && block.text) {
                    if (text.length + block.text.length > STREAM_LINE_LIMIT) {
                      throw Object.assign(new Error('CLI turn text exceeded the output limit'), { code: 'outputLimitExceeded' });
                    }
                    text += block.text;
                  } else if (!sawThinkingDelta && block?.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) {
                    if (wroteFallbackThinking) reasoning.push('\n');
                    reasoning.push(block.thinking);
                    wroteFallbackThinking = true;
                  }
                }
              }
              const parsedUsage = normalizeUsage(message.usage);
              if (parsedUsage) usage = addUsage(usage, parsedUsage);
            }
            return;
          }
          if (event.type === 'error') {
            failure = event.error?.message || event.message || 'OMP turn failed.';
          }
        },
      });
      if (code !== 0 || failure || !reportedSessionId || !text.trim()) {
        const message = failure || (code !== 0
          ? stderr.trim() || 'OMP exited before completing the turn.'
          : !reportedSessionId ? 'OMP did not report a session ID.' : 'OMP returned an empty response.');
        const error = new Error(message);
        if (usage) error.usage = usage;
        if (isCliAuthFailure(message, OMP_AUTH_FAILURE)) error.code = 'notLoggedIn';
        else if (MISSING_SESSION.test(message)) error.code = 'sessionEnded';
        throw error;
      }
      return {
        text,
        usage,
        reasoning: reasoning.flush() || undefined,
      };
    },
    async close() {
      let closeError;
      try {
        await processScope.close(Object.assign(new Error('OMP transport is closed.'), { code: 'sessionEnded' }));
      } catch (err) {
        closeError = err;
      } finally {
        await rm(sessionDir, { recursive: true, force: true }).catch((err) => {
          if (!closeError) throw err;
        });
      }
      if (closeError) throw closeError;
    },
  };
}

export const ompBackend = { supportsImages: false, checkStatus, createTransport };
