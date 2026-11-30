import os from 'node:os';
import path from 'node:path';
import { createAgentProcessScope, PAUSE_ABORT_REASON, runAgentProcess } from './agent-process.js';

const AUTH_FAILURE = /\b(?:not logged in|authentication (?:failed|required)|unauthorized|invalid api key|incorrect api key|missing api key|401\s+unauthorized)\b/i;
const MISSING_THREAD = /no (?:saved )?(?:session|thread) found|(?:session|thread|rollout path) not found/i;
const THREAD_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const AUTH_STORE = 'cli_auth_credentials_store="auto"';
const DISABLED_FEATURES = [
  'shell_tool', 'unified_exec', 'shell_snapshot', 'apps', 'plugins', 'hooks', 'view_image',
  'browser_use', 'computer_use', 'multi_agent', 'multi_agent_v2', 'skill_search', 'skill_mcp_dependency_install',
];
const USAGE_FIELDS = [
  ['inputTokens', 'input_tokens'],
  ['outputTokens', 'output_tokens'],
  ['thinkingTokens', 'reasoning_output_tokens'],
  ['cacheReadTokens', 'cached_input_tokens'],
];
const rejectedApiKeys = new Map();

function comparableModelCatalog(layers) {
  return Array.isArray(layers) && layers.length > 0 && layers.every(({ name, config }) =>
    config && typeof config === 'object' &&
    (config.model_provider == null || config.model_provider === 'openai') &&
    config.model_catalog_json == null && config.model_providers?.openai == null &&
    config.chatgpt_base_url == null && config.openai_base_url == null &&
    config.features?.api_key_model_discovery == null && config.features?.runtime_agent_instances == null &&
    (config.model == null || ['user', 'project'].includes(name?.type)));
}

const rpcLine = (message) => `${JSON.stringify(message)}\n`;

async function readDefaultModel(cli) {
  let defaultModel;
  let expectedId = 0;
  try {
    const { code } = await runAgentProcess(cli, [
      'app-server', '--listen', 'stdio://', '-c', AUTH_STORE,
      '-c', 'analytics.enabled=false', '-c', 'features.remote_control=false',
      '-c', 'features.plugins=false', '-c', 'project_root_markers=[]',
    ], {
      backend: 'codex', cwd: os.tmpdir(), keepStdinOpen: true, timeoutMs: 5_000,
      input: rpcLine({
        id: 0, method: 'initialize', params: { clientInfo: { name: 'agy_browser_use', version: '1.0.0' } },
      }),
      onLine(line, stdin) {
        const reply = JSON.parse(line);
        if (reply?.id !== expectedId) return;
        const { result } = reply;
        expectedId += 1;
        if (reply.id === 0 && result) {
          stdin.write(rpcLine({ method: 'initialized', params: {} }));
          stdin.write(rpcLine({ id: 1, method: 'config/read', params: { includeLayers: true } }));
          return;
        }
        if (reply.id === 1 && comparableModelCatalog(result?.layers)) {
          stdin.write(rpcLine({ id: 2, method: 'model/list', params: {} }));
          return;
        }
        if (reply.id === 2 && result?.nextCursor == null && Array.isArray(result?.data)) {
          const defaults = result.data.filter((entry) => entry?.isDefault === true);
          const model = defaults[0]?.model;
          if (defaults.length === 1 && typeof model === 'string' && /^[\w./:-]+$/.test(model) && model !== 'default') {
            defaultModel = model;
          }
        }
        stdin.end();
      },
    });
    if (code === 0) return defaultModel;
  } catch {}
}

async function checkStatus({ cli }) {
  if (!cli) {
    return { installed: false, loggedIn: false, reason: 'notInstalled', error: 'Install Codex CLI or set CODEX_PATH.' };
  }
  try {
    const { code, stdout, stderr } = await runAgentProcess(cli, ['-c', AUTH_STORE, 'login', 'status'], { backend: 'codex', timeoutMs: 10_000 });
    const apiKey = cli.env?.CODEX_API_KEY?.trim();
    if (apiKey && rejectedApiKeys.get(cli.path) === apiKey) {
      return { installed: true, loggedIn: false, reason: 'notLoggedIn', error: 'Codex rejected CODEX_API_KEY. Replace or unset it.' };
    }
    const status = `${stdout}\n${stderr}`;
    if (code === 0 || (code === 1 && apiKey && /not logged in/i.test(status))) {
      const defaultModel = await readDefaultModel(cli);
      return { installed: true, loggedIn: true, defaultModel };
    }
    if (AUTH_FAILURE.test(status)) {
      return { installed: true, loggedIn: false, reason: 'notLoggedIn', error: 'Run codex login or set CODEX_API_KEY.' };
    }
    return { installed: true, loggedIn: false, reason: 'exited', error: 'Codex login status could not be determined.' };
  } catch (err) {
    const missing = err.code === 'ENOENT';
    return {
      installed: !missing,
      loggedIn: false,
      reason: missing ? 'notInstalled' : err.code === 'timeout' ? 'timeout' : 'exited',
      error: missing ? 'Codex CLI could not be launched.' : err.message,
    };
  }
}

function turnUsage(snapshot, previous) {
  if (!snapshot) return undefined;
  const usage = {};
  for (const [key, source] of USAGE_FIELDS) {
    const current = snapshot[source];
    const baseline = previous?.[source] ?? 0;
    if (!Number.isSafeInteger(current) || current < 0 || !Number.isSafeInteger(baseline) || baseline < 0) continue;
    if (current < baseline) return undefined;
    usage[key] = current - baseline;
  }
  if (usage.inputTokens !== undefined && usage.outputTokens !== undefined) {
    usage.totalTokens = usage.inputTokens + usage.outputTokens;
  }
  return Object.keys(usage).length ? usage : undefined;
}

function createTransport({ cli, cwd, model, effort }) {
  const processScope = createAgentProcessScope(cli, cwd, 'codex');
  const apiKey = cli.env?.CODEX_API_KEY?.trim();
  const baseArgs = [
    'exec', '--json', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules', '--sandbox', 'read-only',
    '-c', 'approval_policy="never"', '-c', 'web_search="disabled"', '-c', AUTH_STORE,
    '-c', 'project_root_markers=[]', '-c', 'project_doc_max_bytes=0',
  ];
  for (const feature of DISABLED_FEATURES) baseArgs.push('-c', `features.${feature}=false`);
  if (process.platform === 'win32') baseArgs.push('-c', 'windows.sandbox="unelevated"');
  if (model) baseArgs.push(`--model=${model}`);
  if (effort) baseArgs.push('-c', `model_reasoning_effort=${JSON.stringify(effort)}`);
  let threadId;
  let previousUsage;
  let pausedThread = false;

  return {
    async request(prompt, { signal, onActivity, onReady, imagePaths = [] } = {}) {
      const requestSignal = signal ? AbortSignal.any([processScope.signal, signal]) : processScope.signal;
      requestSignal.throwIfAborted();
      const args = [...baseArgs];
      if (threadId) args.push('resume', threadId);
      for (const imagePath of imagePaths) {
        const relative = path.relative(cwd, imagePath);
        if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
          throw new Error('Codex image paths must be inside the session directory.');
        }
        if (relative.includes(',')) throw new Error('Codex image paths cannot contain commas.');
        args.push('--image', relative);
      }
      const reasoning = [];
      let text = '';
      let startedId;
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
                if (typeof startedId === 'string' && THREAD_ID.test(startedId) && (!threadId || threadId === startedId)) onReady?.();
                break;
              case 'item.started':
              case 'item.updated':
              case 'item.completed': {
                const { type, text: itemText } = event.item ?? {};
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
              case 'turn.completed': completed = event; break;
              case 'turn.failed': failure = event.error?.message ?? 'Codex turn failed.'; break;
              case 'error': streamError = event.message; break;
            }
          },
        });
        if (code !== 0 || failure || !completed) {
          const message = failure || streamError || stderr.trim() || 'Codex exited before completing the turn.';
          const error = new Error(message);
          if (AUTH_FAILURE.test(message)) {
            if (apiKey) rejectedApiKeys.set(cli.path, apiKey);
            error.code = 'notLoggedIn';
          } else if (MISSING_THREAD.test(message) && !pausedThread) error.code = 'sessionEnded';
          throw error;
        }
        if (typeof startedId !== 'string' || !THREAD_ID.test(startedId) || (threadId && startedId !== threadId)) {
          const error = new Error('Codex did not return the expected thread ID.');
          if (!pausedThread) error.code = 'sessionEnded';
          throw error;
        }
        if (apiKey && rejectedApiKeys.get(cli.path) === apiKey) rejectedApiKeys.delete(cli.path);
        const usage = turnUsage(completed.usage, previousUsage);
        if (pausedThread && usage?.totalTokens === undefined) {
          throw new Error('Codex did not report usable token usage after resuming a paused turn.');
        }
        pausedThread = false;
        previousUsage = completed.usage;
        threadId = startedId;
        return { text, usage, reasoning: reasoning.join('\n') || undefined };
      } catch (err) {
        if (err === PAUSE_ABORT_REASON) {
          if (!threadId && typeof startedId === 'string' && THREAD_ID.test(startedId)) threadId = startedId;
          pausedThread = Boolean(threadId);
        } else if (err.code !== 'previousProcessPending') {
          previousUsage = undefined;
        }
        throw err;
      }
    },
    close() {
      return processScope.close(Object.assign(new Error('Codex transport is closed.'), { code: 'sessionEnded' }));
    },
  };
}

export const codexBackend = { supportsImages: true, checkStatus, createTransport };
