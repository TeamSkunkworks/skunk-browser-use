import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanupError, cliGroupCleanup, isCliProcessEnv, reapCliProcessTree, spawnCliProcess, stopUnmanagedCliProcessTree } from './cli-process-group.js';
import { createBoundedLineReader, STDERR_LIMIT, STREAM_LINE_LIMIT } from './cli-output-limits.js';

const WINDOWS = process.platform === 'win32';
const OUTPUT_LIMIT = 1024 * 1024;

export const PAUSE_ABORT_REASON = new Error('Browser query paused');
const EXIT_TIMEOUT_MS = 5_000;
const WINDOWS_PAUSE_TIMEOUT_MS = 25_000;

const BACKEND_ENV = {
  codex: new Set(['CODEX_HOME', 'CODEX_API_KEY', 'OPENAI_API_KEY', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR']),
  claude: new Set(['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL']),
  opencode: new Set(['OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR', 'OPENCODE_CONFIG_CONTENT', 'OPENCODE_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'XAI_API_KEY', 'OPENROUTER_API_KEY']),
  meta: new Set(['META_API_KEY', 'MUSE_SAFETY_IDENTIFIER']),
  omp: new Set([
    'OMP_PROFILE', 'PI_CODING_AGENT_DIR', 'PI_PACKAGE_DIR', 'PI_NO_PTY',
    'ANTHROPIC_API_KEY', 'ANTHROPIC_OAUTH_TOKEN', 'ANTHROPIC_FOUNDRY_API_KEY',
    'CLAUDE_CODE_USE_FOUNDRY', 'FOUNDRY_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS',
    'OPENAI_API_KEY', 'GEMINI_API_KEY', 'COPILOT_GITHUB_TOKEN',
    'AZURE_OPENAI_API_KEY', 'GROQ_API_KEY', 'CEREBRAS_API_KEY', 'XAI_API_KEY',
    'OPENROUTER_API_KEY', 'KILO_API_KEY', 'MISTRAL_API_KEY', 'ZAI_API_KEY',
    'UMANS_AI_CODING_PLAN_API_KEY', 'ABLITERATION_API_KEY', 'KIRO_API_KEY',
    'MINIMAX_API_KEY', 'OPENCODE_API_KEY', 'CURSOR_ACCESS_TOKEN',
    'CLINE_API_KEY', 'COMMAND_CODE_API_KEY', 'CHARM_HYPER_API_KEY',
    'AI_GATEWAY_API_KEY', 'STEPFUN_API_KEY', 'HELMCODE_API_KEY',
    'WAFER_SERVERLESS_API_KEY', 'YOLO_AUTO_API_KEY',
    'SINGULARITYAPI_DEV_API_KEY', 'SINGULARITYAPI_TECH_API_KEY',
    'ARKANECLOUD_API_KEY', 'SCW_SECRET_KEY', 'OTARI_API_KEY', 'OTARI_BASE_URL',
    'VERDA_INFERENCE_API_KEY', 'OLLAMA_HOST',
    'AWS_PROFILE', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY',
    'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION', 'GOOGLE_APPLICATION_CREDENTIALS',
  ]),
};

const WINDOWS_WRAPPER_ENTRIES = {
  codex: [['@openai', 'codex', 'bin', 'codex.js']],
  opencode: [
    ['@opencode', 'cli', 'bin', 'opencode.exe'],
    ['opencode-ai', 'bin', 'opencode.exe'],
  ],
};

function childEnvironment(source, backend) {
  return Object.fromEntries(Object.entries(source).filter(([key]) => {
    const name = WINDOWS ? key.toUpperCase() : key;
    return isCliProcessEnv(name) || BACKEND_ENV[backend]?.has(name);
  }));
}

async function waitForProcessExits(pendingExits, signal) {
  let timer;
  let abort;
  try {
    return await Promise.race([
      Promise.all(pendingExits).then(() => true),
      new Promise((resolve, reject) => {
        signal?.throwIfAborted();
        abort = () => reject(signal.reason);
        signal?.addEventListener('abort', abort, { once: true });
        timer = setTimeout(() => resolve(false), EXIT_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (abort) signal?.removeEventListener('abort', abort);
  }
}

function executable(file) {
  try {
    if (!fs.statSync(file).isFile()) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function inspectCliFile(name, file) {
  let stats;
  try {
    stats = fs.statSync(file);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return { ok: false, pathError: 'notFound', error: `File not found: ${file}` };
    }
    return { ok: false, pathError: 'notExecutable', error: `File is not accessible (${err?.code || err?.message}): ${file}` };
  }
  if (!stats.isFile()) {
    return { ok: false, pathError: 'notExecutable', error: `Path is not a file: ${file}` };
  }
  if (WINDOWS && /\.(cmd|bat|ps1)$/i.test(file)) {
    if (!Object.hasOwn(WINDOWS_WRAPPER_ENTRIES, name) || /\.ps1$/i.test(file)) {
      return { ok: false, pathError: 'unsupportedWrapper', error: `Unsupported Windows wrapper script: ${file}` };
    }
    const entries = WINDOWS_WRAPPER_ENTRIES[name].map((segments) => path.join(path.dirname(file), 'node_modules', ...segments));
    const entry = entries.find((candidate) => fs.existsSync(candidate));
    if (!entry) {
      return { ok: false, pathError: 'unsupportedWrapper', error: `Unsupported Windows wrapper script (missing ${path.basename(entries[0])} entry): ${file}` };
    }
    if (!executable(entry)) {
      return { ok: false, pathError: 'notExecutable', error: `Wrapper entry is not executable: ${entry}` };
    }
    return name === 'codex' ? { ok: true, command: process.execPath, prefix: [entry] } : { ok: true, command: entry, prefix: [] };
  }
  try {
    fs.accessSync(file, fs.constants.X_OK);
  } catch {
    return { ok: false, pathError: 'notExecutable', error: `File is not executable: ${file}` };
  }
  return { ok: true, command: file, prefix: [] };
}

function cliFromSpec(file, spec, env) {
  return {
    path: file,
    env,
    spawn(args, options = {}) {
      return spawnCliProcess(spec.command, spec.prefix.length ? [...spec.prefix, ...args] : args, {
        stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env, ...options, shell: false,
      });
    },
  };
}

function cliAt(name, file, env) {
  const spec = inspectCliFile(name, file);
  return spec.ok ? cliFromSpec(file, spec, env) : null;
}

export function diagnoseAgentCli(name, env = process.env) {
  const envName = `${name.toUpperCase()}_PATH`;
  const configured = env[envName]?.trim();
  if (configured) {
    const resolved = path.resolve(configured);
    const spec = inspectCliFile(name, resolved);
    if (spec.ok) return { cli: cliFromSpec(resolved, spec, env), configuredPath: resolved, pathError: null, error: null };
    return { cli: null, configuredPath: resolved, pathError: spec.pathError, error: `${envName}: ${spec.error}` };
  }
  const cli = findAgentCli(name, env);
  return { cli, configuredPath: null, pathError: null, error: null };
}

export function findAgentCli(name, env = process.env) {
  const configured = env[`${name.toUpperCase()}_PATH`]?.trim();
  if (configured) return cliAt(name, path.resolve(configured), env);
  const binName = name === 'meta' ? 'muse' : name;
  const basename = WINDOWS ? `${binName}.exe` : binName;
  const home = os.homedir();
  const dirs = (env.PATH || env.Path || '').split(path.delimiter).map((dir) => dir.trim()).filter(Boolean);
  if (name === 'claude') dirs.push(path.join(home, '.local', 'bin'));
  if (name === 'grok') dirs.push(path.join(home, '.grok', 'bin'), path.join(home, '.local', 'bin'));
  if (name === 'opencode') dirs.push(path.join(home, '.opencode', 'bin'), path.join(home, '.local', 'bin'));
  if (name === 'meta') dirs.push(path.join(home, '.muse', 'bin'), path.join(home, '.local', 'bin'));
  if (name === 'omp') {
    dirs.push(path.join(home, '.omp', 'bin'), path.join(home, '.local', 'bin'));
    if (WINDOWS) dirs.push(path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'omp'));
  }
  for (const dir of dirs) {
    const base = path.resolve(dir.replace(/^"(.*)"$/, '$1'));
    const cli = cliAt(name, path.join(base, basename), env)
      || (WINDOWS && Object.hasOwn(WINDOWS_WRAPPER_ENTRIES, name) ? cliAt(name, path.join(base, `${binName}.cmd`), env) : null);
    if (cli) return cli;
  }
  return null;
}

export function createAgentProcessScope(cli, cwd, backend) {
  const lifetime = new AbortController();
  const pendingExits = new Set();
  return {
    signal: lifetime.signal,
    async run(args, options) {
      if (pendingExits.size) {
        const exited = await waitForProcessExits(pendingExits, options?.signal);
        if (!exited || pendingExits.size) {
          throw Object.assign(new Error('Previous CLI process has not exited.'), { code: 'previousProcessPending' });
        }
      }
      const signal = options?.signal ? AbortSignal.any([lifetime.signal, options.signal]) : lifetime.signal;
      return runAgentProcess(options?.cli || cli, args, {
        ...options,
        cwd: options?.cwd ?? cwd,
        backend,
        signal,
        pendingExits,
      });
    },
    async close(reason) {
      lifetime.abort(reason);
      if (!pendingExits.size) return;
      if (!await waitForProcessExits(pendingExits)) throw cleanupError();
    },
    async waitForExits() {
      const seen = new Set();
      let failed = null;
      while (true) {
        const pending = [...pendingExits].filter((exit) => !seen.has(exit));
        if (!pending.length) break;
        for (const exit of pending) seen.add(exit);
        const results = await Promise.allSettled(pending);
        if (!failed) failed = results.find((result) => result.status === 'rejected') || null;
      }
      if (failed) throw failed.reason;
    },
  };
}

export function runAgentProcess(cli, args, { cwd, backend, signal, input, onLine, keepStdinOpen, timeoutMs, pendingExits, maxLineLength = STREAM_LINE_LIMIT } = {}) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const spawnedAt = Date.now();
    const proc = cli.spawn(args, { cwd, env: childEnvironment(cli.env, backend) });
    let settled = false;
    let stdout = '';
    let stderr = '';
    let stdinError;
    let pausing = false;
    let terminating = false;
    let termination;
    let groupExit;
    let rejectExit;
    function closePipes() {
      proc.stdin.destroy();
      proc.stdout.destroy();
      proc.stderr.destroy();
    }
    function reapGroup() {
      if (terminating) return;
      const cleanup = reapCliProcessTree(proc, spawnedAt);
      if (!cleanup) return;
      terminating = true;
      termination = cleanup;
      cleanup.catch((error) => rejectExit?.(error));
    }
    function stop() {
      if (terminating) return;
      terminating = true;
      groupExit = cliGroupCleanup.stop(proc);
      termination = (groupExit ?? stopUnmanagedCliProcessTree(proc, spawnedAt)).finally(closePipes);
      termination.catch((error) => {
        rejectExit?.(error);
        if (pausing) finish(error);
      });
    }
    const exit = pendingExits && new Promise((resolveExit, reject) => {
      rejectExit = reject;
      proc.once('close', () => {
        reapGroup();
        resolveExit(termination);
      });
    });
    if (exit) {
      pendingExits.add(exit);
      exit.then(() => pendingExits.delete(exit), () => {});
    }
    function finish(error, code = null, closed = false) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (error) {
        if (!closed) stop();
        if (groupExit || (!pausing && WINDOWS && proc.pid && termination)) termination.then(() => reject(error), reject);
        else reject(error);
      } else {
        resolve({ code, stdout, stderr });
      }
    }
    let timer = timeoutMs ? setTimeout(() => {
      finish(Object.assign(new Error('CLI response timed out'), { code: 'timeout' }));
    }, timeoutMs) : null;
    const abort = () => {
      if (signal.reason !== PAUSE_ABORT_REASON) {
        finish(signal.reason instanceof Error ? signal.reason : new Error('CLI request aborted'));
        return;
      }
      pausing = true;
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (WINDOWS && proc.pid) {
          finish(cleanupError());
          closePipes();
        } else {
          finish(PAUSE_ABORT_REASON);
        }
      }, WINDOWS && proc.pid ? WINDOWS_PAUSE_TIMEOUT_MS : EXIT_TIMEOUT_MS);
      stop();
    };
    signal?.addEventListener('abort', abort, { once: true });
    proc.on('error', finish);
    proc.once('close', (code) => {
      reapGroup();
      if (pausing) {
        Promise.resolve(termination).then(
          () => finish(PAUSE_ABORT_REASON, code, true),
          (error) => finish(error, code, true),
        );
      } else {
        finish(code === 0 ? stdinError : null, code, true);
      }
    });
    proc.stdin.on('error', (err) => { stdinError = err; });
    proc.stderr.setEncoding('utf8').on('data', (text) => {
      stderr = (stderr + text).slice(-STDERR_LIMIT);
    });
    if (onLine) {
      const lineReader = createBoundedLineReader({
        maxLineLength,
        onLine(line) {
          if (settled) return;
          try { onLine(line, proc.stdin); } catch (err) { finish(err); }
        },
        onLimitExceeded() {
          finish(Object.assign(new Error('CLI stream record exceeded the line limit'), { code: 'lineLimitExceeded' }));
        },
      });
      proc.stdout.on('data', (chunk) => {
        if (!settled) lineReader.push(chunk);
      });
      proc.stdout.on('end', () => {
        if (!settled) lineReader.end();
      });
    } else {
      proc.stdout.setEncoding('utf8').on('data', (text) => {
        if (settled) return;
        stdout += text;
        if (stdout.length > OUTPUT_LIMIT) finish(new Error('CLI output exceeded the status limit'));
      });
    }
    if (keepStdinOpen) proc.stdin.write(input);
    else proc.stdin.end(input);
  });
}
