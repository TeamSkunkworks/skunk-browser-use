import { spawnSync } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { clipText } from '../../extension/agent/page-tools.js';
import { EFFORT_LEVELS, pickDefaultModel } from '../../extension/shared/model-options.js';
import { stripAnsi } from './action-parser.js';
import { isAgyLoginFailure } from './agy-login.js';
import { cliGroupCleanup, reapCliProcessTree, spawnCliProcess, stopUnmanagedCliProcessTree, waitForCliClose } from './cli-process-group.js';
import {
  appendBoundedText,
  STATUS_DIAGNOSTIC_LIMIT,
  STATUS_MODEL_LINE_LIMIT,
  STATUS_MODELS_LIMIT,
} from './cli-output-limits.js';

export {
  actionFromResultEvent,
  extractAndValidateAction,
  extractAndValidatePlan,
  parseStreamLine,
  planFromResultEvent,
  reasoningFromStreamEvent,
  stripAnsi,
} from './action-parser.js';
export {
  ACTION_SCHEMA,
  actionSchemaFor,
  batchActionsFor,
  strictActionSchemaFor,
  strictPlanSchema,
} from './action-schema.js';
export { isAgyLoginFailure } from './agy-login.js';
export {
  PAGE_LOG_LIMIT,
  buildObservation,
  elementDeltaBlock,
  formatLastActionResult,
  formatReadResultArchive,
  isShorterElementDelta,
  logFailureLines,
  observationElementsBlock,
  pageIdentities,
} from './observation-builder.js';
export {
  THREAD_GOAL_LENGTH,
  THREAD_RESULT_LENGTH,
  buildRetryPrompt,
  buildRunGoalPrompt,
  buildSessionPreamble,
} from './session-prompts.js';
export { hasUntrustedFenceMarker } from './untrusted-fence.js';

function requireAgyExecutable(filePath) {
  if (process.platform === 'win32' && /\.ps1$/i.test(filePath)) {
    throw Object.assign(new Error(`Unsupported Windows wrapper script: ${filePath}`), { code: 'EINVAL', pathError: 'unsupportedWrapper' });
  }
  let stats;
  try {
    stats = fs.statSync(filePath);
  } catch (err) {
    const pathError = err?.code === 'ENOENT' || err?.code === 'ENOTDIR' ? 'notFound' : 'notExecutable';
    throw Object.assign(err, { pathError });
  }
  if (!stats.isFile()) {
    throw Object.assign(new Error(`Not an agy executable: ${filePath}`), { code: 'EACCES', pathError: 'notExecutable' });
  }
  if (process.platform !== 'win32') {
    try {
      fs.accessSync(filePath, fs.constants.X_OK);
    } catch (err) {
      throw Object.assign(err, { pathError: 'notExecutable' });
    }
  }
  return filePath;
}

function isAgyExecutable(filePath) {
  try {
    requireAgyExecutable(filePath);
    return true;
  } catch {
    return false;
  }
}

function resolveAgyOnPath(pathEnv) {
  const win = process.platform === 'win32';
  const sep = win ? ';' : ':';
  const names = win ? ['agy.exe', 'agy.cmd', 'agy.bat', 'agy'] : ['agy'];
  for (const rawDir of String(pathEnv || '').split(sep)) {
    const dir = win ? rawDir.trim().replace(/^"(.*)"$/, '$1') : rawDir;
    if (!dir) continue;
    const base = path.resolve(dir);
    for (const name of names) {
      const full = path.join(base, name);
      if (isAgyExecutable(full)) return full;
    }
  }
  return '';
}

export function findAgyPath(env = process.env) {
  if (env.AGY_PATH) return requireAgyExecutable(path.resolve(env.AGY_PATH));

  const home = os.homedir();
  const userBin = path.join(home, '.agy', 'bin');
  const candidates = process.platform === 'win32' ? [
    path.resolve(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'agy', 'bin', 'agy.exe'),
    path.join(userBin, 'agy.exe'),
    path.join(userBin, 'agy'),
    'C:\\Program Files\\agy\\agy.exe',
  ] : [path.join(userBin, 'agy')];

  for (const candidate of candidates) {
    if (isAgyExecutable(candidate)) return candidate;
  }

  return resolveAgyOnPath(env.PATH || env.Path) || 'agy';
}

function percentToken(parts) {
  let token = 'AGY_PCT';
  const blob = parts.join('\n');
  while (blob.includes(`%${token}%`)) token += 'X';
  return token;
}

export function agyLaunch(agyPath, args, platform = process.platform) {
  const list = (Array.isArray(args) ? args : []).map((arg) => String(arg));
  const isCmd = platform === 'win32' && /\.(cmd|bat)$/i.test(String(agyPath));
  if (!isCmd) {
    return { command: agyPath, args: list, shell: false, windowsVerbatimArguments: false, envPatch: null };
  }
  const token = percentToken([agyPath, ...list]);
  const quote = (value) => `"${String(value).replace(/%/g, `%${token}%`).replace(/"/g, '""')}"`;
  const commandLine = [quote(agyPath), ...list.map(quote)].join(' ');
  const command = process.env.ComSpec || 'cmd.exe';
  const cmdArgs = ['/d', '/s', '/c', `"${commandLine}"`];
  if (command.length + 3 + cmdArgs.join(' ').length > 8191) {
    throw new Error('agy.cmd/.bat 실행 명령이 Windows cmd.exe의 8191자 제한을 넘습니다. AGY_PATH에 agy.exe 경로를 지정해 주세요.');
  }
  return {
    command,
    args: cmdArgs,
    shell: false,
    windowsVerbatimArguments: true,
    envPatch: { [token]: '%' },
  };
}

const AGY_PROCESS_ENV = new Set([
  'PATH', 'PATHEXT', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
  'HOMEDRIVE', 'HOMEPATH', 'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
]);

export function agyProcessEnvironment() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    const name = process.platform === 'win32' ? key.toUpperCase() : key;
    if (AGY_PROCESS_ENV.has(name)) env[name] = value;
  }
  return env;
}

export function spawnAgy(agyPath, args, options = {}) {
  const spec = agyLaunch(agyPath, args);
  const { env = agyProcessEnvironment(), ...rest } = options;
  return spawnCliProcess(spec.command, spec.args, {
    ...rest,
    env: spec.envPatch ? { ...env, ...spec.envPatch } : env,
    shell: false,
    windowsVerbatimArguments: spec.windowsVerbatimArguments,
  });
}

export function readAgyVersion(agyPath, { timeout = 15000 } = {}) {
  const spec = agyLaunch(agyPath, ['--version']);
  const result = spawnSync(spec.command, spec.args, {
    encoding: 'utf8',
    timeout,
    windowsHide: true,
    shell: false,
    windowsVerbatimArguments: spec.windowsVerbatimArguments,
    env: { ...agyProcessEnvironment(), ...spec.envPatch },
  });
  return result.stdout?.trim() || null;
}

const AGY_STATUS_TIMEOUT_MS = 15000;
const AGY_STATUS_DETAIL_LENGTH = 200;

export let cachedAvailableModels = [];

export function splitModelEffort(id) {
  const text = String(id || '');
  const match = /-(low|medium|high)$/.exec(text);
  if (!match) return { base: text, effort: '' };
  return { base: text.slice(0, match.index), effort: match[1] };
}

function variantFor(list, base, effort) {
  const exact = `${base}-${effort}`;
  if (list.includes(exact)) return exact;
  const wantedIndex = EFFORT_LEVELS.indexOf(effort);
  let best = '';
  let bestDistance = Infinity;
  for (const id of list) {
    const parts = splitModelEffort(id);
    if (parts.base !== base || !parts.effort) continue;
    const distance = Math.abs(EFFORT_LEVELS.indexOf(parts.effort) - wantedIndex);
    if (distance < bestDistance) {
      best = id;
      bestDistance = distance;
    }
  }
  return best;
}

export function resolveModelAndEffort(models, requested, effort) {
  const list = Array.isArray(models) ? models : [];
  const wanted = EFFORT_LEVELS.includes(effort) ? effort : 'low';
  const useDefault = !requested || requested === 'default';
  const base = splitModelEffort(useDefault ? pickDefaultModel(list) : requested).base;
  if (!base) return { model: '', effort: wanted };

  let model = variantFor(list, base, wanted);
  if (!model) {
    if (list.includes(base)) model = base;
    else if (list.length === 0) model = useDefault ? base : requested;
    else model = useDefault ? '' : requested;
  }
  return { model, effort: splitModelEffort(model).effort || wanted };
}

function parseAvailableModelLine(line) {
  const trimmed = stripAnsi(line).trim();
  if (!trimmed || trimmed.startsWith('Fetching')) return null;
  const [modelId] = trimmed.split(/\s+/);
  return modelId && modelId.length > 2 && modelId.includes('-') ? modelId : null;
}

export function parseAvailableModels(output) {
  const models = [];
  for (const line of (output || '').split('\n')) {
    const modelId = parseAvailableModelLine(line);
    if (modelId) {
      models.push(modelId);
    }
  }
  return models;
}

export const STATUS_CACHE_TTL_MS = 45000;
export const STATUS_STALE_MAX_MS = 10 * 60 * 1000;

let statusCache = null;
let statusInflight = null;
let statusQueued = null;
let statusGeneration = 0;
let agyStatusShuttingDown = false;
let agyStatusController = new AbortController();
const activeAgyStatusCleanups = new Set();

export function resetAgyStatusCache() {
  statusGeneration += 1;
  statusCache = null;
  statusInflight = null;
  statusQueued = null;
  cachedAvailableModels = [];
  agyStatusShuttingDown = false;
  agyStatusController = new AbortController();
  activeAgyStatusCleanups.clear();
}

export function invalidateAgyStatusCache() {
  statusGeneration += 1;
  statusCache = null;
  statusInflight = null;
  statusQueued = null;
  cachedAvailableModels = [];
}

function refreshAgyStatus(now, force = false) {
  if (agyStatusShuttingDown) {
    return Promise.reject(Object.assign(new Error('Bridge is shutting down.'), { code: 'bridgeShuttingDown' }));
  }
  if (statusQueued) return statusQueued;
  if (statusInflight && !force) return statusInflight;
  const generation = statusGeneration;
  const previous = statusInflight;
  const check = previous ? previous.catch(() => {}).then(() => {
    if (statusQueued === pending) statusQueued = null;
    if (statusGeneration !== generation) return getAgyStatus({ now });
    return runAgyStatusCheck({}, generation);
  }) : runAgyStatusCheck({}, generation);
  const pending = check.then((value) => {
    if (statusInflight === pending && statusGeneration === generation) {
      if (!agyStatusShuttingDown) statusCache = { value, at: now() };
      statusInflight = null;
    }
    return value;
  }, (err) => {
    if (statusInflight === pending) statusInflight = null;
    throw err;
  });
  statusInflight = pending;
  if (previous) statusQueued = pending;
  return pending;
}

export async function getAgyStatus({ force = false, now = Date.now } = {}) {
  if (agyStatusShuttingDown) {
    throw Object.assign(new Error('Bridge is shutting down.'), { code: 'bridgeShuttingDown' });
  }
  if (!force && statusCache) {
    const age = now() - statusCache.at;
    if (age < STATUS_CACHE_TTL_MS) return statusCache.value;
    if (statusCache.value?.loggedIn && age < STATUS_STALE_MAX_MS) {
      refreshAgyStatus(now).catch(() => {});
      return statusCache.value;
    }
  }
  return refreshAgyStatus(now, force);
}

export async function closeAgyStatusChecks() {
  agyStatusShuttingDown = true;
  if (!agyStatusController.signal.aborted) {
    agyStatusController.abort(new Error('Bridge is shutting down.'));
  }
  const tasks = [...activeAgyStatusCleanups];
  if (statusInflight) tasks.push(statusInflight.catch(() => {}));
  const results = await Promise.allSettled(tasks);
  const failed = results.find((result) => result.status === 'rejected');
  if (failed) throw failed.reason;
}

function firstOutputLine(...texts) {
  for (const text of texts) {
    const line = stripAnsi(text)
      .split('\n')
      .map((item) => item.trim())
      .find((item) => item && !item.startsWith('Fetching'));
    if (line) return clipText(line, AGY_STATUS_DETAIL_LENGTH);
  }
  return '';
}

function failedAgyStatus({ installed, reason, error, errorKey, errorParams }) {
  return {
    installed,
    loggedIn: false,
    error,
    ...(errorKey ? { errorKey } : {}),
    ...(errorParams ? { errorParams } : {}),
    reason,
    availableModels: [],
  };
}

export async function checkAgyStatus(options = {}) {
  return runAgyStatusCheck(options, statusGeneration);
}

async function runAgyStatusCheck({
  timeoutMs = AGY_STATUS_TIMEOUT_MS,
  outputLimit = STATUS_DIAGNOSTIC_LIMIT,
  maxModels = STATUS_MODELS_LIMIT,
  maxModelLineLength = STATUS_MODEL_LINE_LIMIT,
  signal,
} = {}, generation = statusGeneration) {
  let cliPath;
  try {
    cliPath = findAgyPath();
  } catch (err) {
    const override = process.env.AGY_PATH?.trim();
    const resolvedOverride = override ? path.resolve(override) : '';
    return {
      ...failedAgyStatus({ installed: false, reason: 'notInstalled', error: err.message }),
      cliPath: resolvedOverride || 'agy',
      ...(resolvedOverride ? { configuredPath: resolvedOverride } : {}),
      ...(err?.pathError ? { pathError: err.pathError } : {}),
      ...(err?.pathError ? { statusCode: err.pathError, statusParams: { backend: 'agy', cliPath: resolvedOverride || 'agy', pathEnv: 'AGY_PATH' } } : {}),
    };
  }
  const combinedSignal = signal
    ? AbortSignal.any([agyStatusController.signal, signal])
    : agyStatusController.signal;
  if (combinedSignal.aborted) {
    return {
      ...failedAgyStatus({
        installed: true,
        reason: 'exited',
        error: 'agy 상태 확인이 중단되었습니다.',
        errorKey: 'bridge.status.agy.aborted',
      }),
      cliPath,
    };
  }

  const spawnedAt = Date.now();
  return new Promise((resolve) => {
    let output = '';
    let errorOutput = '';
    let stdoutTail = '';
    let stderrTail = '';
    let loginHintSummary = '';
    const collectedModels = [];
    let modelsOverflow = false;
    let stdoutLine = '';
    let discardStdoutLine = false;
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let child;
    let childExited;
    let timer;
    let settled = false;
    let stopping = false;
    let cleanupPromise = null;

    const cleanupChild = () => {
      if (cleanupPromise) return cleanupPromise;
      const runCleanup = (async () => {
        try {
          child.stdin?.end();
          const groupStop = cliGroupCleanup.stop(child);
          if (groupStop) {
            await groupStop;
            await waitForCliClose(childExited, 1500);
          } else {
            await stopUnmanagedCliProcessTree(child, spawnedAt, { waitForClose: () => waitForCliClose(childExited, 1500) });
          }
        } finally {
          child.stdout?.destroy();
          child.stderr?.destroy();
        }
      })();
      cleanupPromise = runCleanup;
      activeAgyStatusCleanups.add(runCleanup);
      runCleanup.then(
        () => {
          activeAgyStatusCleanups.delete(runCleanup);
        },
        () => {},
      );
      return runCleanup;
    };

    const settle = (status) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      combinedSignal.removeEventListener('abort', onAbort);
      resolve({ ...status, cliPath });
    };

    const onAbort = async () => {
      stopping = true;
      try {
        await cleanupChild();
      } catch {}
      settle(failedAgyStatus({
        installed: true,
        reason: 'exited',
        error: 'agy 상태 확인이 중단되었습니다.',
        errorKey: 'bridge.status.agy.aborted',
      }));
    };

    try {
      child = spawnAgy(cliPath, ['models'], { windowsHide: true });
    } catch (err) {
      return settle(failedAgyStatus({
        installed: false,
        reason: 'notInstalled',
        error: 'agy CLI가 설치되어 있지 않습니다: ' + err.message,
        errorKey: 'bridge.status.agy.notInstalled',
        errorParams: { message: err.message },
      }));
    }

    childExited = new Promise((resolveExit) => {
      child.once('close', resolveExit);
      child.once('error', resolveExit);
    });

    combinedSignal.addEventListener('abort', onAbort, { once: true });

    timer = setTimeout(async () => {
      stopping = true;
      let error = 'agy 상태 확인 시간 초과 (응답이 없어 로그인 여부를 알 수 없습니다)';
      let errorKey = 'bridge.status.agy.timeout';
      try {
        await cleanupChild();
      } catch {
        error += ' — CLI 프로세스 종료를 확인하지 못했습니다.';
        errorKey = 'bridge.status.agy.timeoutCleanupFailed';
      }
      settle(failedAgyStatus({ installed: true, reason: 'timeout', error, errorKey }));
    }, timeoutMs);

    const trackLoginHint = (tail, chunk) => {
      if (!chunk) return tail;
      const windowText = tail + chunk;
      if (!loginHintSummary && isAgyLoginFailure(windowText)) {
        const matchedLine = stripAnsi(windowText)
          .split('\n')
          .map((item) => item.trim())
          .find((item) => item && isAgyLoginFailure(item));
        if (matchedLine) {
          loginHintSummary = clipText(matchedLine, AGY_STATUS_DETAIL_LENGTH);
        }
      }
      return windowText.slice(-256);
    };

    const collectModelLine = (line) => {
      if (modelsOverflow) return;
      const modelId = parseAvailableModelLine(line);
      if (!modelId) return;
      if (collectedModels.length >= maxModels) {
        modelsOverflow = true;
        return;
      }
      collectedModels.push(modelId);
    };

    const consumeStdoutModels = (chunk, flush = false) => {
      if (modelsOverflow) return;
      let start = 0;
      if (chunk) {
        let newlineIndex = chunk.indexOf('\n', start);
        while (newlineIndex !== -1) {
          const segment = chunk.slice(start, newlineIndex);
          if (!discardStdoutLine && stdoutLine.length + segment.length <= maxModelLineLength) {
            collectModelLine(stdoutLine + segment);
          }
          stdoutLine = '';
          discardStdoutLine = false;
          start = newlineIndex + 1;
          if (modelsOverflow) return;
          newlineIndex = chunk.indexOf('\n', start);
        }
        const rest = chunk.slice(start);
        if (!discardStdoutLine) {
          if (stdoutLine.length + rest.length > maxModelLineLength) {
            stdoutLine = '';
            discardStdoutLine = true;
          } else {
            stdoutLine += rest;
          }
        }
      }
      if (flush && !discardStdoutLine && stdoutLine) {
        collectModelLine(stdoutLine);
        stdoutLine = '';
      }
    };

    child.stdin?.on('error', () => {});
    child.stdout.on('data', (d) => {
      const chunk = stdoutDecoder.write(d);
      output = appendBoundedText(output, chunk, outputLimit);
      stdoutTail = trackLoginHint(stdoutTail, chunk);
      consumeStdoutModels(chunk);
    });
    child.stderr.on('data', (d) => {
      const chunk = stderrDecoder.write(d);
      errorOutput = appendBoundedText(errorOutput, chunk, outputLimit);
      stderrTail = trackLoginHint(stderrTail, chunk);
    });

    child.on('error', (err) => {
      if (stopping) return;
      settle(failedAgyStatus({
        installed: false,
        reason: 'notInstalled',
        error: 'agy CLI를 실행할 수 없습니다: ' + err.message,
        errorKey: 'bridge.status.agy.spawnFailed',
        errorParams: { message: err.message },
      }));
    });

    child.on('close', (code) => {
      if (settled || stopping) return;
      const groupStop = reapCliProcessTree(child, spawnedAt);
      if (groupStop) {
        activeAgyStatusCleanups.add(groupStop);
        groupStop.then(
          () => {
            activeAgyStatusCleanups.delete(groupStop);
          },
          () => {},
        );
      }
      const stdoutEnd = stdoutDecoder.end();
      const stderrEnd = stderrDecoder.end();
      output = appendBoundedText(output, stdoutEnd, outputLimit);
      errorOutput = appendBoundedText(errorOutput, stderrEnd, outputLimit);
      stdoutTail = trackLoginHint(stdoutTail, stdoutEnd);
      stderrTail = trackLoginHint(stderrTail, stderrEnd);
      consumeStdoutModels(stdoutEnd, true);
      if (code === 0 && modelsOverflow) {
        if (statusGeneration === generation) cachedAvailableModels = [];
        return settle(failedAgyStatus({
          installed: true,
          reason: 'noModels',
          error: `agy 모델 목록이 상한(${maxModels}개)을 초과해 파싱을 중단했습니다.`,
          errorKey: 'bridge.status.agy.modelsOverflow',
          errorParams: { maxModels },
        }));
      }
      const models = code === 0 ? collectedModels : [];
      if (models.length > 0) {
        if (statusGeneration === generation) cachedAvailableModels = models;
        return settle({
          installed: true,
          loggedIn: true,
          error: null,
          details: 'agy 정상 연결됨',
          detailsKey: 'bridge.status.agy.connected',
          availableModels: models,
        });
      }
      const rawSummary = firstOutputLine(errorOutput, output);
      const summary = rawSummary || '출력이 없습니다';
      if (loginHintSummary || isAgyLoginFailure(`${errorOutput}\n${output}`)) {
        if (statusGeneration === generation) cachedAvailableModels = [];
        return settle(failedAgyStatus({
          installed: true,
          reason: 'notLoggedIn',
          error: 'agy CLI에 로그인되어 있지 않습니다: ' + (loginHintSummary || summary),
          errorKey: 'bridge.status.agy.notLoggedIn',
          errorParams: { summary: loginHintSummary || rawSummary },
        }));
      }
      if (code === 0) {
        return settle(failedAgyStatus({
          installed: true,
          reason: 'noModels',
          error: 'agy가 사용 가능한 모델 목록을 돌려주지 않았습니다: ' + summary,
          errorKey: 'bridge.status.agy.noModels',
          errorParams: { summary: rawSummary },
        }));
      }
      settle(failedAgyStatus({
        installed: true,
        reason: 'exited',
        error: `agy CLI가 비정상 종료했습니다 (종료 코드 ${code ?? '없음'}): ${summary}`,
        errorKey: 'bridge.status.agy.exited',
        errorParams: { code: code ?? '', summary: rawSummary },
      }));
    });
  });
}

export const BRIDGE_AGENT_NAME = 'agy-bridge';

export function bridgeAgentDefinition({ viewImages = false } = {}) {
  return [
    '---',
    `name: ${BRIDGE_AGENT_NAME}`,
    'description: Browser automation through the bridge. Built-in shell, browser, and subagent tools are removed, and MCP servers are not inherited.',
    'tools:',
    '  - finish',
    ...(viewImages ? ['  - view_file'] : []),
    'inheritMcp: false',
    '---',
    'Browser automation through the bridge only.',
    '',
  ].join('\n');
}
