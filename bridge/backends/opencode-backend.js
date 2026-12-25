import { createAgentProcessScope, runAgentProcess } from './agent-process.js';
import { createReasoningBuffer } from './cli-output-limits.js';
import { isCliAuthFailure, isCliSessionId } from './cli-session-validation.js';
import { classifyCliStatusError, cliNotInstalledStatus } from './cli-status-error.js';

const OPENCODE_AUTH_FAILURE = /\b(?:not logged in|please (?:run )?opencode auth login|unauthorized|invalid api key|missing api key|authentication failed|no credentials)\b/i;
const MISSING_SESSION = /session(?:\s+id)?\s+not found|no (?:saved )?session found/i;
const MODEL_LINE_PATTERN = /^[A-Za-z0-9._:/#-]+$/;
const OPENCODE_SESSION_ID = /^ses_[A-Za-z0-9_-]{6,128}$/;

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
  if (input !== undefined && output !== undefined) {
    const total = input + output + (cacheRead ?? 0) + (cacheWrite ?? 0);
    if (Number.isSafeInteger(total)) usage.totalTokens = total;
  }
  return Object.keys(usage).length ? usage : undefined;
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

function hasStoredCredential(stdout) {
  const lines = String(stdout ?? '').split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return false;
  return lines.some((line) => !/^(?:no (?:credentials|integrations|accounts)|none)\b/i.test(line));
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
    const auth = await exec(['auth', 'list'], { signal, timeoutMs: 10_000 });
    const combined = `${auth.stdout}\n${auth.stderr}`;
    if (auth.code !== 0 || isCliAuthFailure(combined, OPENCODE_AUTH_FAILURE) || !hasStoredCredential(auth.stdout)) {
      return {
        installed: true,
        loggedIn: false,
        reason: 'notLoggedIn',
        error: 'Run opencode auth login or configure a provider API key.',
        errorKey: 'bridge.status.opencode.notLoggedIn',
      };
    }
    const version = await exec(['--version'], { signal, timeoutMs: 5_000 }).catch(() => ({ code: 1, stdout: '' }));
    const versionMatch = /\bv?(\d+\.\d+\.\d+)\b/.exec(String(version.stdout ?? '').trim());
    const cliVersion = version.code === 0 && versionMatch ? versionMatch[1] : undefined;
    const modelsResult = await exec(['models'], { signal, timeoutMs: 5_000 }).catch(() => ({ code: 1, stdout: '' }));
    const availableModels = modelsResult.code === 0 ? parseModels(modelsResult.stdout) : [];
    return {
      installed: true,
      loggedIn: true,
      ...(cliVersion ? { cliVersion } : {}),
      availableModels,
    };
  } catch (err) {
    return classifyCliStatusError(err, {
      error: 'OpenCode CLI could not be launched.',
      errorKey: 'bridge.status.opencode.launchFailed',
    });
  }
}

function createTransport({ cli, cwd, model, effort }) {
  const processScope = createAgentProcessScope(cli, cwd, 'opencode');
  const baseArgs = ['run', '--format', 'json', '--standalone', '--archived'];
  const selectedModel = modelArg(model, effort);
  if (selectedModel) baseArgs.push('--model', selectedModel);
  let sessionId;

  function rejectIsolation(message) {
    sessionId = undefined;
    throw new Error(`OpenCode ${message}`);
  }

  return {
    async request(prompt, { signal, onActivity, onReady, onPromptAccepted } = {}) {
      const requestSignal = signal ? AbortSignal.any([processScope.signal, signal]) : processScope.signal;
      requestSignal.throwIfAborted();
      const args = [...baseArgs];
      if (sessionId) args.push('--session', sessionId);
      const reasoning = createReasoningBuffer();
      let text = '';
      let usage;
      let failure;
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
            onReady?.();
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
            if (parsedUsage) usage = parsedUsage;
          }
          if (eventType === 'error') {
            failure = event.error?.data?.message || event.error?.message || event.message || 'OpenCode turn failed.';
          }
        },
      });
      if (code !== 0 || failure) {
        const message = failure || stderr.trim() || 'OpenCode exited before completing the turn.';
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
