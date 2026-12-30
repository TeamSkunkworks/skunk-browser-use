import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createAgentProcessScope, runAgentProcess } from './agent-process.js';
import { isCliAuthFailure, isCliSessionId } from './cli-session-validation.js';
import { classifyCliStatusError, cliNotInstalledStatus } from './cli-status-error.js';
import { addUsage, isTokenCount, normalizeUsage } from './session-usage.js';

const AUTH_FAILURE = /\b(?:not logged in|missing meta credentials|unauthorized|invalid api key|missing api key|authentication failed)\b/i;
const MISSING_SESSION = /session\s+not found|session id\s+not found|no (?:saved )?session found/i;
const LOGIN_HINT = 'Run muse login or set META_API_KEY.';
const ISOLATION_ARGS = [
  '--preset', 'empty', '-c', 'run.toolset=[]', '--disable-shell', '--disable-write',
  '--disable-web-tools', '--disable-reminders', '--disable-request-user-input', '--no-foreign-personal-context',
];

function parseVersion(stdout) {
  const trimmed = String(stdout ?? '').trim();
  const match = /^Muse Code (\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?)(?:\s|$)/i.exec(trimmed);
  return match ? match[1] : (trimmed || undefined);
}

function statusError(message, errorKey) {
  return {
    installed: true, loggedIn: false, reason: 'exited', error: message, errorKey,
  };
}

async function checkStatus({ cli, signal, run }) {
  if (!cli) {
    return cliNotInstalledStatus({
      error: 'Install Meta Muse Code CLI (muse) or set META_PATH.',
      errorKey: 'bridge.status.meta.notInstalled',
    });
  }
  const exec = run || ((args, opts) => runAgentProcess(cli, args, { ...opts, backend: 'meta' }));
  try {
    signal?.throwIfAborted();
    const version = await exec(['--version'], { signal, timeoutMs: 5_000 });
    signal?.throwIfAborted();
    if (version.code !== 0) {
      return statusError(version.stderr.trim() || 'Meta Muse Code CLI could not be launched.', 'bridge.status.meta.launchFailed');
    }
    const cliVersion = parseVersion(version.stdout);
    const catalog = await exec(['exec', '--provider', 'meta', '--list-models'], { signal, timeoutMs: 10_000 });
    signal?.throwIfAborted();
    if (catalog.code !== 0) {
      if (isCliAuthFailure(catalog.stderr, AUTH_FAILURE)) {
        return {
          installed: true, loggedIn: false, cliVersion, reason: 'notLoggedIn', error: LOGIN_HINT,
          errorKey: 'bridge.status.meta.notLoggedIn',
        };
      }
      return statusError(catalog.stderr.trim() || 'Muse Code could not list models.', 'bridge.status.meta.launchFailed');
    }
    const availableModels = [...new Set(catalog.stdout.match(/\bmuse-[a-z0-9.-]+\b/gi))];
    return { installed: true, loggedIn: true, cliVersion, availableModels };
  } catch (err) {
    signal?.throwIfAborted();
    if (err?.name === 'AbortError' || err?.code === 'cliCleanupFailed') throw err;
    return classifyCliStatusError(err, {
      error: 'Meta Muse Code CLI could not be launched.',
      errorKey: 'bridge.status.meta.launchFailed',
    });
  }
}

async function isolatedCli(cli, root) {
  const source = Object.fromEntries(Object.entries(cli.env).map(([key, value]) => [
    process.platform === 'win32' ? key.toUpperCase() : key, value,
  ]));
  const config = path.join(root, 'config');
  const authDirectory = path.join(config, 'muse');
  if (!source.META_API_KEY?.trim()) {
    const originalConfig = source.XDG_CONFIG_HOME || path.join(
      (process.platform === 'win32' ? source.USERPROFILE : source.HOME) || os.homedir(), '.config',
    );
    await mkdir(authDirectory, { recursive: true, mode: 0o700 });
    await copyFile(path.join(originalConfig, 'muse', 'auth.json'), path.join(authDirectory, 'auth.json')).catch((err) => {
      if (err?.code !== 'ENOENT') throw err;
    });
  }
  return { ...cli, env: { ...source, XDG_CONFIG_HOME: config, XDG_DATA_HOME: path.join(root, 'data') } };
}

function runUsage(models) {
  let usage;
  if (!Array.isArray(models)) return usage;
  for (const model of models) {
    if (!model) continue;
    const total = isTokenCount(model.input_tokens) && isTokenCount(model.output_tokens)
      ? model.input_tokens + model.output_tokens : undefined;
    const entry = normalizeUsage({
      input_tokens: model.input_tokens,
      output_tokens: model.output_tokens,
      thinking_tokens: model.reasoning_tokens,
      cache_read_tokens: model.cached_tokens,
      total_tokens: total,
    });
    if (!entry) {
      usage = addUsage(usage, { incomplete: true });
      continue;
    }
    if (entry.totalTokens === undefined || !isTokenCount(total)) {
      delete entry.totalTokens;
      entry.incomplete = true;
    }
    usage = addUsage(usage, entry);
  }
  return usage;
}

async function createTransport({ cli, cwd = os.tmpdir(), model }) {
  const root = await mkdtemp(path.join(cwd, 'muse-'));
  const workspace = path.join(root, 'workspace');
  let processScope;
  try {
    await mkdir(workspace, { mode: 0o700 });
    processScope = createAgentProcessScope(await isolatedCli(cli, root), workspace, 'meta');
  } catch (err) {
    await rm(root, { recursive: true, force: true });
    throw err;
  }
  const baseArgs = ['exec', '--json', '--provider', 'meta', '--workspace', workspace, ...ISOLATION_ARGS];
  if (model) baseArgs.push('--model', model);
  let sessionId;
  return {
    async request(prompt, { signal, onActivity, onReady, onPromptAccepted } = {}) {
      const requestSignal = signal ? AbortSignal.any([processScope.signal, signal]) : processScope.signal;
      requestSignal.throwIfAborted();
      const promptFile = path.join(root, `${randomUUID()}.txt`);
      const args = [...baseArgs, '--prompt-file', promptFile];
      if (sessionId) args.push('--session-id', sessionId);
      let usage;
      let completion;
      let failure;
      let reportedSessionId = false;
      let accepted = false;
      try {
        await writeFile(promptFile, prompt, { mode: 0o600, flag: 'wx' });
        const { code, stderr } = await processScope.run(args, {
          signal: requestSignal,
          onLine(line) {
            let record;
            try { record = JSON.parse(line); } catch { return; }
            if (record?.schema_version !== 1) return;
            onActivity?.();
            if (record.stream?.kind === 'session' && isCliSessionId(record.stream.id)) {
              if (sessionId && record.stream.id !== sessionId) {
                sessionId = undefined;
                throw new Error('Muse Code reported a different session ID after resume.');
              }
              sessionId = record.stream.id;
              if (!reportedSessionId) onReady?.();
              reportedSessionId = true;
            }
            const { payload, payload_type: type } = record;
            if (type?.startsWith('tool.') ||
                (type === 'task.lifecycle.proposed' && payload?.event?.task_kind?.startsWith('tool.'))) {
              sessionId = undefined;
              throw new Error('Muse Code emitted a tool event in the isolated session.');
            }
            if (type === 'turn.input.user' && !accepted) {
              accepted = true;
              onPromptAccepted?.();
            } else if (type === 'run.usage') {
              usage = runUsage(payload?.models);
            } else if (type === 'run.terminal.completed') {
              completion = payload?.text;
            } else if (type?.startsWith('run.terminal.')) {
              failure = typeof payload?.reason === 'string' && payload.reason.trim() ? payload.reason.trim() : 'Muse Code turn failed.';
            }
          },
        });
        if (code === 0 && !failure && reportedSessionId && typeof completion === 'string' && completion.trim()) {
          return { text: completion, usage };
        }
        const message = failure || (code !== 0
          ? stderr.trim() || 'Muse Code exited before completing the turn.'
          : !reportedSessionId ? 'Muse Code did not report a session ID.' : 'Muse Code returned an empty response.');
        const error = new Error(message);
        if (usage) error.usage = usage;
        if (isCliAuthFailure(message, AUTH_FAILURE)) error.code = 'notLoggedIn';
        else if (MISSING_SESSION.test(message)) error.code = 'sessionEnded';
        throw error;
      } finally {
        await rm(promptFile, { force: true });
      }
    },
    async close() {
      let closeError;
      try {
        await processScope.close(Object.assign(new Error('Muse Code transport is closed.'), { code: 'sessionEnded' }));
      } catch (err) {
        closeError = err;
      } finally {
        await rm(root, { recursive: true, force: true }).catch((err) => {
          if (!closeError) throw err;
        });
      }
      if (closeError) throw closeError;
    },
  };
}

export const metaBackend = { supportsImages: false, checkStatus, createTransport };
