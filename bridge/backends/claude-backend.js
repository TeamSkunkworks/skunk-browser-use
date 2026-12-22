import { createAgentProcessScope, runAgentProcess } from './agent-process.js';
import { actionSchemaFor, strictPlanSchema } from './action-schema.js';
import { createReasoningBuffer } from './cli-output-limits.js';
import { isCliAuthFailure, isCliSessionId } from './cli-session-validation.js';

const CLAUDE_AUTH_FAILURE = /\b(?:please (?:run )?\/?login|failed to authenticate|oauth token (?:has )?expired)\b/i;
const MISSING_SESSION = /no (?:saved )?(?:conversation|session) found|(?:conversation|session) not found/i;
const STRUCTURED_OUTPUT_TOOL = 'StructuredOutput';
const CLAUDE_DEFAULT_MODELS = ['sonnet', 'opus', 'haiku'];

async function checkStatus({ cli, signal, run }) {
  if (!cli) {
    return {
      installed: false,
      loggedIn: false,
      reason: 'notInstalled',
      error: 'Install Claude Code CLI or set CLAUDE_PATH.',
      errorKey: 'bridge.status.claude.notInstalled',
    };
  }
  const exec = run || ((args, opts) => runAgentProcess(cli, args, { ...opts, backend: 'claude' }));
  try {
    const { code, stdout, stderr } = await exec(['auth', 'status'], { signal, timeoutMs: 10_000 });
    let status;
    try { status = JSON.parse(stdout); } catch {}
    if (code === 0 && status?.loggedIn === true) {
      const version = await exec(['--version'], { signal, timeoutMs: 5_000 });
      const match = /^(\d+)\.(\d+)\.(\d+)(?=\s|$)/.exec(version.stdout.trim());
      if (version.code === 0 && match) {
        const [, major, minor, patch] = match.map(Number);
        const cliVersion = `${major}.${minor}.${patch}`;
        if (major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 169)))) {
          return {
            installed: true,
            loggedIn: true,
            cliVersion,
            availableModels: [...CLAUDE_DEFAULT_MODELS],
            defaultModel: CLAUDE_DEFAULT_MODELS[0],
          };
        }
        return {
          installed: true,
          loggedIn: false,
          reason: 'incompatible',
          cliVersion,
          error: 'Update Claude Code to 2.1.169 or later for --safe-mode.',
          errorKey: 'bridge.status.claude.incompatible',
          statusCode: 'incompatible',
          statusParams: { backend: 'claude', cliVersion },
        };
      }
      return {
        installed: true,
        loggedIn: false,
        reason: 'incompatible',
        error: 'Update Claude Code to 2.1.169 or later for --safe-mode.',
        errorKey: 'bridge.status.claude.incompatible',
        statusCode: 'incompatible',
        statusParams: { backend: 'claude' },
      };
    }
    if (status?.loggedIn === false || isCliAuthFailure(`${stdout}\n${stderr}`, CLAUDE_AUTH_FAILURE)) {
      return {
        installed: true,
        loggedIn: false,
        reason: 'notLoggedIn',
        error: 'Run claude auth login or configure credentials for Claude Code.',
        errorKey: 'bridge.status.claude.notLoggedIn',
      };
    }
    return {
      installed: true,
      loggedIn: false,
      reason: 'exited',
      error: 'Claude Code authentication status could not be determined.',
      errorKey: 'bridge.status.claude.unknownStatus',
    };
  } catch (err) {
    const missing = err.code === 'ENOENT';
    return {
      installed: !missing,
      loggedIn: false,
      reason: missing ? 'notInstalled' : err.code === 'timeout' ? 'timeout' : 'exited',
      error: missing ? 'Claude Code CLI could not be launched.' : err.message,
      ...(missing ? { errorKey: 'bridge.status.claude.launchFailed' } : {}),
    };
  }
}

function tokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function turnUsage(raw) {
  const input = tokenCount(raw?.input_tokens);
  const cacheWrite = tokenCount(raw?.cache_creation_input_tokens);
  const cacheRead = tokenCount(raw?.cache_read_input_tokens);
  const output = tokenCount(raw?.output_tokens);
  const usage = {};
  if (input !== undefined) {
    usage.inputTokens = input;
    usage.uncachedInputTokens = input;
  }
  if (output !== undefined) usage.outputTokens = output;
  if (cacheRead !== undefined) usage.cacheReadTokens = cacheRead;
  if (cacheWrite !== undefined) usage.cacheWriteTokens = cacheWrite;
  if (input !== undefined && cacheRead !== undefined && cacheWrite !== undefined) {
    const totalInput = input + cacheRead + cacheWrite;
    if (Number.isSafeInteger(totalInput)) usage.totalInputTokens = totalInput;
    if (output !== undefined) {
      const total = totalInput + output;
      if (Number.isSafeInteger(total)) usage.totalTokens = total;
    }
  }
  if (!Object.keys(usage).length) return undefined;
  if (usage.totalTokens === undefined) usage.incomplete = true;
  return usage;
}

function isToolBlock(type) {
  return typeof type === 'string' && (type === 'tool_use' || type === 'tool_result' ||
    type.endsWith('_tool_use') || type.endsWith('_tool_result'));
}

function makeInput(prompt, images, sessionId) {
  const content = [{ type: 'text', text: prompt }];
  for (const { mimeType: media_type, data } of images) {
    content.push({ type: 'image', source: { type: 'base64', media_type, data } });
  }
  return JSON.stringify({
    type: 'user', message: { role: 'user', content }, parent_tool_use_id: null,
    session_id: sessionId || '',
  }) + '\n';
}

function createTransport({ cli, cwd, model, effort, scope, mcpAllowedHosts }) {
  const processScope = createAgentProcessScope(cli, cwd, 'claude');
  const baseArgs = [
    '--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--safe-mode', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--tools', '', '--disallowedTools', '*',
    '--disable-slash-commands', '--no-chrome', '--setting-sources=', '--settings', '{"disableAllHooks":true}',
    '--permission-mode', 'dontAsk',
  ];
  if (model) baseArgs.push(`--model=${model}`);
  if (effort) baseArgs.push(`--effort=${effort}`);
  let sessionId;
  let actionSchema;
  let planSchema;

  function rejectIsolation(message) {
    sessionId = undefined;
    throw new Error(`Claude Code ${message}`);
  }

  return {
    async request(prompt, { signal, onActivity, onReady, onPromptAccepted, images = [], planOnly = false } = {}) {
      const requestSignal = signal ? AbortSignal.any([processScope.signal, signal]) : processScope.signal;
      requestSignal.throwIfAborted();
      const schema = planOnly
        ? planSchema ??= JSON.stringify(strictPlanSchema())
        : actionSchema ??= JSON.stringify(actionSchemaFor(scope, mcpAllowedHosts, { includeHosts: false }));
      const args = [...baseArgs, '--json-schema', schema];
      if (sessionId) args.push('--resume', sessionId);
      const input = makeInput(prompt, images, sessionId);
      let isolated = false;
      let structuredOutputCalls;
      function checkToolBlock(block) {
        if (!isToolBlock(block?.type)) return;
        if (isolated && block.type === 'tool_use' && block.name === STRUCTURED_OUTPUT_TOOL && typeof block.id === 'string' && block.id) {
          (structuredOutputCalls ??= new Set()).add(block.id);
        } else if (block.type !== 'tool_result' || !structuredOutputCalls?.has(block.tool_use_id)) {
          rejectIsolation('emitted a tool event in the isolated session.');
        }
      }
      let result;
      let assistantError;
      let promptAccepted = false;
      const acceptPrompt = () => {
        if (promptAccepted) return;
        promptAccepted = true;
        onPromptAccepted?.();
      };
      const reasoning = createReasoningBuffer();
      const { code, stderr } = await processScope.run(args, {
        signal: requestSignal, input,
        onLine(line) {
          let event;
          try { event = JSON.parse(line); } catch { return; }
          if (typeof event?.type !== 'string') return;
          onActivity?.();
          if (event.type === 'system' && event.subtype === 'init') {
            const { tools, mcp_servers: mcpServers, plugins } = event;
            if (!Array.isArray(tools) || !Array.isArray(mcpServers)) {
              rejectIsolation('did not report its tool and MCP server lists in the isolated session.');
            }
            if (tools.some((tool) => tool !== STRUCTURED_OUTPUT_TOOL) || mcpServers.length || (plugins != null &&
              (!Array.isArray(plugins) || plugins.some((plugin) => plugin?.path !== 'builtin' ||
                typeof plugin.source !== 'string' || !plugin.source.endsWith('@builtin'))))) {
              rejectIsolation('loaded native tools, MCP servers, or external plugins in the isolated session.');
            }
            if (isCliSessionId(event.session_id)) {
              if (sessionId && sessionId !== event.session_id) {
                rejectIsolation('reported a different session ID after resume.');
              }
              sessionId = event.session_id;
            }
            isolated = true;
            onReady?.();
          }
          if (event.parent_tool_use_id || event.type === 'tool_progress' ||
            (event.type === 'tool_use_summary' && (!Array.isArray(event.preceding_tool_use_ids) ||
              !event.preceding_tool_use_ids.length || !event.preceding_tool_use_ids.every((id) => structuredOutputCalls?.has(id))))) {
            rejectIsolation('emitted a tool event in the isolated session.');
          }
          if (event.type === 'stream_event') {
            if (event.event?.type === 'content_block_start') checkToolBlock(event.event.content_block);
            acceptPrompt();
          }
          if (event.type === 'assistant' || event.type === 'user') {
            if (event.type === 'assistant' && event.error) assistantError = event.error;
            const blocks = event.message?.content;
            if (Array.isArray(blocks)) {
              for (const block of blocks) {
                checkToolBlock(block);
                if (event.type === 'assistant' && block?.type === 'thinking' && typeof block.thinking === 'string') {
                  reasoning.push(block.thinking);
                }
              }
            }
            if (event.type === 'assistant') acceptPrompt();
          }
          if (event.type === 'result') {
            if (event.permission_denials?.length) rejectIsolation('reported denied tool use in the isolated session.');
            if (event.subtype === 'success' && !event.is_error && !isolated) {
              rejectIsolation('returned a result before confirming an isolated session.');
            }
            acceptPrompt();
            result ??= event;
          }
        },
      });
      const usage = turnUsage(result?.usage);
      if (code !== 0 || result?.is_error || result?.subtype !== 'success') {
        const message = result?.errors?.join('\n') || result?.result || stderr.trim() || 'Claude Code exited before completing the turn.';
        const error = new Error(message);
        if (usage) error.usage = usage;
        if (assistantError === 'authentication_failed' || assistantError === 'cloud_credential_error' || isCliAuthFailure(message, CLAUDE_AUTH_FAILURE)) {
          error.code = 'notLoggedIn';
        } else if (MISSING_SESSION.test(message)) error.code = 'sessionEnded';
        throw error;
      }
      if (!isCliSessionId(result.session_id) || (sessionId && result.session_id !== sessionId)) {
        throw Object.assign(new Error('Claude Code did not return the expected session ID.'), { code: 'sessionEnded', usage });
      }
      sessionId = result.session_id;
      return {
        text: typeof result.result === 'string' ? result.result : '',
        structuredOutput: result.structured_output && typeof result.structured_output === 'object' ? result.structured_output : undefined,
        usage,
        reasoning: reasoning.flush() || undefined,
      };
    },
    close() {
      return processScope.close(Object.assign(new Error('Claude Code transport is closed.'), { code: 'sessionEnded' }));
    },
  };
}

export const claudeBackend = { supportsImages: true, checkStatus, createTransport };
