import { createAgentProcessScope, runAgentProcess } from './agent-process.js';
import { createReasoningBuffer } from './cli-output-limits.js';
import { isCliAuthFailure, isCliSessionId } from './cli-session-validation.js';
import { classifyCliStatusError, cliNotInstalledStatus } from './cli-status-error.js';

const META_AUTH_FAILURE = /\b(?:not logged in|please (?:run )?(?:\/login|muse auth)|unauthorized|invalid api key|missing api key|authentication failed|meta_api_key)\b/i;
const MISSING_SESSION = /session(?:\s+id)?\s+not found|no (?:saved )?session found/i;
const META_DEFAULT_MODELS = ['muse-spark-1.3', 'muse-spark-1.2'];
const META_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{3,127}$/;

function isMetaSessionId(id) {
  return isCliSessionId(id) || (typeof id === 'string' && META_SESSION_ID.test(id));
}

function tokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const input = tokenCount(raw.input_tokens);
  const output = tokenCount(raw.output_tokens);
  const cacheRead = tokenCount(raw.cache_read_tokens ?? raw.cached_tokens);
  const cacheWrite = tokenCount(raw.cache_write_tokens);
  const reasoning = tokenCount(raw.reasoning_tokens);
  const usage = {};
  if (input !== undefined) usage.inputTokens = input;
  if (output !== undefined) usage.outputTokens = output;
  if (cacheRead !== undefined) usage.cacheReadTokens = cacheRead;
  if (cacheWrite !== undefined) usage.cacheWriteTokens = cacheWrite;
  if (reasoning !== undefined) usage.thinkingTokens = reasoning;
  if (input !== undefined && output !== undefined) {
    const total = input + output;
    if (Number.isSafeInteger(total)) usage.totalTokens = total;
  }
  return Object.keys(usage).length ? usage : undefined;
}

function extractTextContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => (typeof block === 'string' ? block : typeof block?.text === 'string' ? block.text : ''))
    .join('');
}

async function checkStatus({ cli, signal, run }) {
  if (!cli) {
    return cliNotInstalledStatus({
      error: 'Install Meta Muse Code CLI (`muse`) or set META_PATH.',
      errorKey: 'bridge.status.meta.notInstalled',
    });
  }
  const exec = run || ((args, opts) => runAgentProcess(cli, args, { ...opts, backend: 'meta' }));
  try {
    const version = await exec(['--version'], { signal, timeoutMs: 5_000 });
    if (version.code !== 0) {
      return {
        installed: true,
        loggedIn: false,
        reason: 'exited',
        error: version.stderr?.trim() || 'Meta Muse Code CLI could not be launched.',
        errorKey: 'bridge.status.meta.launchFailed',
      };
    }
    const versionMatch = /\bv?(\d+\.\d+\.\d+)\b/.exec(String(version.stdout ?? '').trim());
    const cliVersion = versionMatch ? versionMatch[1] : undefined;
    return {
      installed: true,
      loggedIn: true,
      ...(cliVersion ? { cliVersion } : {}),
      availableModels: [...META_DEFAULT_MODELS],
      defaultModel: META_DEFAULT_MODELS[0],
    };
  } catch (err) {
    return classifyCliStatusError(err, {
      error: 'Meta Muse Code CLI could not be launched.',
      errorKey: 'bridge.status.meta.launchFailed',
    });
  }
}

function createTransport({ cli, cwd, model }) {
  const processScope = createAgentProcessScope(cli, cwd, 'meta');
  const baseArgs = ['exec', '--json', '--no-session-log'];
  if (cwd) baseArgs.push('--workspace', cwd);
  if (model) baseArgs.push('--model', model);
  let sessionId;

  function rejectIsolation(message) {
    sessionId = undefined;
    throw new Error(`Meta Muse Code ${message}`);
  }

  return {
    async request(prompt, { signal, onActivity, onReady, onPromptAccepted } = {}) {
      const requestSignal = signal ? AbortSignal.any([processScope.signal, signal]) : processScope.signal;
      requestSignal.throwIfAborted();
      const args = [...baseArgs];
      if (sessionId) args.push('--session-id', sessionId);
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
          const reportedSession = event.stream?.kind === 'session'
            ? event.stream.id
            : (event.session_id ?? event.sessionId);
          if (isMetaSessionId(reportedSession)) {
            if (sessionId && sessionId !== reportedSession) {
              rejectIsolation('reported a different session ID after resume.');
            }
            sessionId = reportedSession;
            onReady?.();
          }
          const payload = event.payload?.event ?? event;
          const kind = payload?.kind ?? payload?.type;
          if (kind === 'tool_call' || kind === 'tool_use' || kind === 'tool_result') {
            rejectIsolation('emitted a tool event in the isolated session.');
          }
          if (kind === 'model_completed' || kind === 'assistant_message_committed') {
            acceptPrompt();
            const content = extractTextContent(payload.assistant_message?.content ?? payload.content ?? payload.text);
            if (content) text = content;
            const parsedUsage = normalizeUsage(payload.usage);
            if (parsedUsage) usage = parsedUsage;
          } else if (kind === 'reasoning' || kind === 'thinking') {
            const thought = extractTextContent(payload.content ?? payload.text);
            if (thought) {
              acceptPrompt();
              reasoning.push(thought);
            }
          } else if (kind === 'error') {
            failure = payload.error?.message || payload.message || 'Meta Muse Code turn failed.';
          }
        },
      });
      if (code !== 0 || failure) {
        const message = failure || stderr.trim() || 'Meta Muse Code exited before completing the turn.';
        const error = new Error(message);
        if (usage) error.usage = usage;
        if (isCliAuthFailure(message, META_AUTH_FAILURE)) error.code = 'notLoggedIn';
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
      return processScope.close(Object.assign(new Error('Meta Muse Code transport is closed.'), { code: 'sessionEnded' }));
    },
  };
}

export const metaBackend = { supportsImages: false, checkStatus, createTransport };
