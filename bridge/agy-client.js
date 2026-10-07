import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';
import pty from 'node-pty';
import { formatObservationLine } from '../extension/agent/dom-snapshot.js';

const ALLOWED_ACTIONS = new Set([
  'snapshot',
  'click',
  'click_at',
  'type',
  'form_input',
  'scroll',
  'press_key',
  'hover',
  'navigate',
  'find',
  'list_tabs',
  'switch_tab',
  'new_tab',
  'javascript',
  'read_console',
  'read_network',
  'double_click',
  'right_click',
  'drag',
  'upload',
  'dialog',
  'close_tab',
  'read',
  'wait',
  'history',
  'find_search',
  'list_tools',
  'call_tool',
  'done',
]);

function resolveAgyOnPath(pathEnv) {
  const win = process.platform === 'win32';
  const sep = win ? ';' : ':';
  const names = win ? ['agy.exe', 'agy.cmd', 'agy.bat'] : ['agy'];
  for (const dir of String(pathEnv || '').split(sep)) {
    if (!dir) continue;
    for (const name of names) {
      const full = path.join(dir, name);
      if (fs.existsSync(full)) return full;
    }
  }
  return '';
}

export function findAgyPath(env = process.env) {
  if (env.AGY_PATH && fs.existsSync(env.AGY_PATH)) {
    return env.AGY_PATH;
  }

  const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const winCandidate = path.join(localAppData, 'agy', 'bin', 'agy.exe');
  if (fs.existsSync(winCandidate)) {
    return winCandidate;
  }

  const candidates = [
    'agy.exe',
    'agy',
    path.join(os.homedir(), '.agy', 'bin', 'agy.exe'),
    path.join(os.homedir(), '.agy', 'bin', 'agy'),
    'C:\\Program Files\\agy\\agy.exe',
  ];

  for (const cand of candidates) {
    if (fs.existsSync(cand)) return cand;
  }

  return resolveAgyOnPath(env.PATH) || 'agy';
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
  return {
    command: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', `"${commandLine}"`],
    shell: false,
    windowsVerbatimArguments: true,
    envPatch: { [token]: '%' },
  };
}

export function spawnAgy(agyPath, args, options = {}) {
  const spec = agyLaunch(agyPath, args);
  const { shell, windowsVerbatimArguments, env, ...rest } = options;
  const childEnv = spec.envPatch
    ? { ...(env || process.env), ...spec.envPatch }
    : env;
  return spawn(spec.command, spec.args, {
    ...rest,
    ...(childEnv ? { env: childEnv } : {}),
    shell: false,
    windowsVerbatimArguments: spec.windowsVerbatimArguments,
  });
}

export let cachedAvailableModels = [];

export function pickDefaultModel(models) {
  const list = Array.isArray(models) ? models : [];
  const preferred = [
    'gemini-3.8-flash-low',
    'gemini-3.7-flash-low',
    'gemini-3.6-flash-low',
    'gemini-3.8-flash-medium',
  ];
  for (const id of preferred) {
    if (list.includes(id)) return id;
  }
  return list.find((id) => /-flash-low$/.test(id)) || '';
}

export function parseAvailableModels(output) {
  const models = [];
  for (const line of (output || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('Fetching')) continue;
    const [modelId] = trimmed.split(/\s+/);
    if (modelId && modelId.length > 2 && modelId.includes('-')) {
      models.push(modelId);
    }
  }
  return models;
}

/**
 * Checks whether agy CLI is installed and logged in.
 */
export async function checkAgyStatus() {
  const agyPath = findAgyPath();

  return new Promise((resolve) => {
    let output = '';
    let errorOutput = '';
    let child;

    try {
      child = spawnAgy(agyPath, ['models']);
    } catch (err) {
      return resolve({
        installed: false,
        loggedIn: false,
        error: 'agy CLI가 설치되어 있지 않습니다: ' + err.message,
      });
    }

    const timer = setTimeout(() => {
      try { child.kill(); } catch (_) {}
      resolve({
        installed: true,
        loggedIn: false,
        error: 'agy 상태 확인 시간 초과 (로그인 상태를 확인하세요)',
      });
    }, 7000);

    child.stdout.on('data', (d) => { output += d.toString(); });
    child.stderr.on('data', (d) => { errorOutput += d.toString(); });

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({
        installed: false,
        loggedIn: false,
        error: 'agy CLI를 실행할 수 없습니다: ' + err.message,
      });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0 && (output.includes('Gemini') || output.includes('flash') || output.includes('models') || output.length > 20)) {
        const models = parseAvailableModels(output);
        cachedAvailableModels = models;
        resolve({
          installed: true,
          loggedIn: true,
          error: null,
          details: 'agy 정상 연결됨',
          availableModels: models,
        });
      } else {
        const fullErr = (errorOutput + ' ' + output).trim();
        resolve({
          installed: true,
          loggedIn: false,
          error: 'agy CLI에 로그인되어 있지 않습니다: ' + (fullErr || 'Exit code ' + code),
        });
      }
    });
  });
}

export const ACTION_SCHEMA = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: ['snapshot', 'click', 'click_at', 'double_click', 'right_click', 'drag', 'type', 'form_input', 'upload', 'scroll', 'press_key', 'hover', 'navigate', 'find', 'list_tabs', 'switch_tab', 'new_tab', 'close_tab', 'javascript', 'read_console', 'read_network', 'dialog', 'read', 'wait', 'history', 'find_search', 'list_tools', 'call_tool', 'done'],
    },
    reason: { type: 'string', description: 'Brief internal rationale for choosing this action' },
    ref: { type: 'integer' },
    text: { type: 'string' },
    url: { type: 'string' },
    press_enter: { type: 'boolean' },
    key: { type: 'string' },
    modifiers: { type: 'array', items: { type: 'string' } },
    direction: { type: 'string', enum: ['down', 'up', 'left', 'right'] },
    amount: { type: 'integer' },
    message: { type: 'string', description: 'User-facing answer, summary, or completion message when action is done' },
    question: { type: 'string' },
    x: { type: 'integer' },
    y: { type: 'integer' },
    query: { type: 'string' },
    option: { type: 'string' },
    checked: { type: 'boolean' },
    tabId: { type: 'integer' },
    code: { type: 'string' },
    accept: { type: 'boolean' },
    path: { type: 'string' },
    files: { type: 'array', items: { type: 'string' } },
    toRef: { type: 'integer' },
    toX: { type: 'integer' },
    toY: { type: 'integer' },
    cursor: { type: 'string' },
    maxLength: { type: 'integer' },
    timeoutMs: { type: 'integer' },
    state: { type: 'string', enum: ['visible', 'hidden'] },
    go: { type: 'string', enum: ['back', 'forward', 'reload'] },
    tool: { type: 'string' },
    args: { type: 'object' },
  },
  required: ['action', 'reason'],
};

function getAgyArgs(promptText, { model, effort, useSchema = true } = {}) {
  const args = ['-p', promptText, '--output-format', 'json'];
  const eff = effort || process.env.AGY_EFFORT || 'low';
  args.push('--effort', eff);

  let targetModel = model || process.env.AGY_MODEL;
  if (!targetModel || targetModel === 'default') {
    targetModel = pickDefaultModel(cachedAvailableModels);
  }

  if (targetModel && targetModel !== 'default') {
    if (cachedAvailableModels.length === 0 || cachedAvailableModels.includes(targetModel)) {
      args.push('--model', targetModel);
    }
  }

  args.push('--disable-slash-commands');
  if (useSchema) {
    args.push('--json-schema', JSON.stringify(ACTION_SCHEMA));
  }
  return args;
}

/**
 * Run agy -p <prompt> --output-format json
 * If stdout is empty, wraps with node-pty.
 */
function runAgyCommand(promptText, { signal, agyPath = findAgyPath(), model, effort, useSchema = false } = {}) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let killed = false;

    if (signal?.aborted) {
      return reject(new Error('Operation aborted by user'));
    }

    const child = spawnAgy(agyPath, getAgyArgs(promptText, { model, effort, useSchema }));

    const abortHandler = () => {
      killed = true;
      try { child.kill('SIGTERM'); } catch (_) {}
      reject(new Error('Operation aborted by user'));
    };

    if (signal) {
      signal.addEventListener('abort', abortHandler, { once: true });
    }

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    child.on('error', (err) => {
      if (signal) signal.removeEventListener('abort', abortHandler);
      reject(err);
    });

    child.on('close', (code) => {
      if (signal) signal.removeEventListener('abort', abortHandler);
      if (killed) return;

      const trimmedStdout = stdout.trim();
      if (trimmedStdout.length > 0) {
        return resolve({ stdout: trimmedStdout, usedPty: false, exitCode: code });
      }

      // stdout is empty! Wrap with pty as required:
      // "stdout이 비면 pty로 감싼다."
      runAgyWithPty(promptText, { signal, agyPath, model, effort, useSchema })
        .then(resolve)
        .catch(reject);
    });
  });
}

/**
 * Executes agy wrapped with node-pty when stdout is empty
 */
function runAgyWithPty(promptText, { signal, agyPath = findAgyPath(), model, effort, useSchema = false } = {}) {
  return new Promise((resolve, reject) => {
    let output = '';
    let proc;

    if (signal?.aborted) {
      return reject(new Error('Operation aborted by user'));
    }

    try {
      proc = pty.spawn(agyPath, getAgyArgs(promptText, { model, effort, useSchema }), {
        cols: 120,
        rows: 40,
        cwd: process.cwd(),
        env: process.env,
      });
    } catch (err) {
      return reject(new Error('Failed to spawn pty: ' + err.message));
    }

    const abortHandler = () => {
      try { proc.kill(); } catch (_) {}
      reject(new Error('Operation aborted by user'));
    };

    if (signal) {
      signal.addEventListener('abort', abortHandler, { once: true });
    }

    proc.onData((data) => {
      output += data;
    });

    proc.onExit(({ exitCode }) => {
      if (signal) signal.removeEventListener('abort', abortHandler);
      resolve({ stdout: output.trim(), usedPty: true, exitCode });
    });
  });
}

/**
 * Extracts and parses single action JSON from agy response
 */
export function extractAndValidateAction(rawOutput) {
  // If already parsed object
  if (rawOutput && typeof rawOutput === 'object' && !Array.isArray(rawOutput)) {
    if (rawOutput.structured_output && typeof rawOutput.structured_output === 'object') {
      return normalizeAction(rawOutput.structured_output);
    }
    if (rawOutput.action) {
      return normalizeAction(rawOutput);
    }
  }

  let responseText = rawOutput;

  // agy JSON output format is {"response": "...", "structured_output": {...}, ...}
  try {
    const agyJson = JSON.parse(rawOutput);
    // Direct structured_output from agy --json-schema: bypass regex completely!
    if (agyJson && agyJson.structured_output && typeof agyJson.structured_output === 'object') {
      return normalizeAction(agyJson.structured_output);
    }
    if (agyJson && typeof agyJson.response === 'string') {
      responseText = agyJson.response;
    }
  } catch (_) {
    // rawOutput might be direct text or pty output
  }

  // Extract JSON block or find first JSON structure
  let jsonString = '';
  const fenceMatch = responseText.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenceMatch) {
    jsonString = fenceMatch[1].trim();
  } else {
    // Try direct parse first
    const trimmed = responseText.trim();
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      jsonString = trimmed;
    } else {
      // Determine whether array or object appears first
      const firstBrace = responseText.indexOf('{');
      const firstBracket = responseText.indexOf('[');
      let startIdx = -1;
      let endIdx = -1;

      if (firstBracket !== -1 && (firstBrace === -1 || firstBracket < firstBrace)) {
        startIdx = firstBracket;
        endIdx = responseText.lastIndexOf(']');
      } else if (firstBrace !== -1) {
        startIdx = firstBrace;
        endIdx = responseText.lastIndexOf('}');
      }

      if (startIdx !== -1 && endIdx > startIdx) {
        jsonString = responseText.substring(startIdx, endIdx + 1).trim();
      } else {
        throw new Error('No JSON object found in response: ' + responseText.slice(0, 200));
      }
    }
  }

  let parsed;
  try {
    parsed = JSON.parse(jsonString);
  } catch (e) {
    throw new Error('JSON parsing failed: ' + e.message + ' -> ' + jsonString.slice(0, 200));
  }
  return normalizeAction(parsed);
}

function normalizeAction(parsed) {
  // Unwrap single-element array if the model wrapped its single action in []
  if (Array.isArray(parsed)) {
    if (parsed.length === 1) {
      parsed = parsed[0];
    } else {
      throw new Error(`Action must be a single JSON object, but received multiple actions (${parsed.length} in array). Only ONE action is permitted per step.`);
    }
  }

  // Check 1: Must be a non-null object
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Action must be a single JSON object, but received non-object');
  }

  // Unwrap actions array if single entry
  if (Array.isArray(parsed.actions)) {
    if (parsed.actions.length === 1 && !parsed.action) {
      parsed = parsed.actions[0];
    } else if (parsed.actions.length > 1) {
      throw new Error('Received multiple actions in "actions" array. Only ONE action is permitted per step.');
    }
  }

  // Check 2: Must have action property
  if (!parsed.action || typeof parsed.action !== 'string') {
    throw new Error('Missing "action" string field in action object');
  }

  const actionName = parsed.action.toLowerCase().trim();

  // Check 3: Action must be one of allowed actions
  if (!ALLOWED_ACTIONS.has(actionName)) {
    throw new Error(`Action "${actionName}" is not allowed. Allowed actions are: ${Array.from(ALLOWED_ACTIONS).join(', ')}`);
  }

  // Normalize action name
  parsed.action = actionName;

  if (actionName === 'done') {
    if (!parsed.message) {
      if (parsed.answer) parsed.message = parsed.answer;
      else if (parsed.text) parsed.message = parsed.text;
      else if (parsed.result) parsed.message = parsed.result;
      else if (parsed.summary) parsed.message = parsed.summary;
    }
  }

  if (!parsed.reason) {
    parsed.reason = parsed.message || `Perform ${actionName}`;
  }

  return parsed;
}

export function extractReasoning(rawOutput) {
  if (!rawOutput || typeof rawOutput !== 'string') return '';
  try {
    const agyJson = JSON.parse(rawOutput);
    const bits = [];
    if (typeof agyJson.response === 'string' && agyJson.response.trim() && !agyJson.response.trim().startsWith('{')) {
      bits.push(agyJson.response.trim());
    }
    for (const key of ['reasoning', 'thinking', 'thought']) {
      if (typeof agyJson[key] === 'string' && agyJson[key].trim()) bits.push(agyJson[key].trim());
    }
    return bits.join('\n').slice(0, 1500);
  } catch (_) {
    return '';
  }
}

export function stripAnsi(text) {
  return String(text || '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
}

export function parseStreamLine(line) {
  const clean = stripAnsi(line).trim();
  if (!clean.startsWith('{')) return null;
  try {
    return JSON.parse(clean);
  } catch (_) {
    return null;
  }
}

export function actionFromResultEvent(event) {
  if (!event || event.event !== 'result') return null;
  const result = event.result || {};
  if (result.structured_output && typeof result.structured_output === 'object') {
    return extractAndValidateAction(result.structured_output);
  }
  if (typeof result.response === 'string' && result.response.trim()) {
    return extractAndValidateAction(result.response);
  }
  return null;
}

const ACTION_RULES = `You control a Chrome tab through one JSON action per turn.
The run stays on the tab the user is already viewing. Navigate only when the goal needs a different page.
The text observation is the page. Do not call tools, do not read files, and do not use a browser. Decide from the elements and visible text only.
Allowed actions:
- snapshot
- click { ref, modifiers? } modifiers are ctrl, alt, shift, meta. ctrl or meta on a link opens it in a new tab
- double_click { ref } or { x, y }
- right_click { ref } or { x, y }
- drag { ref, toRef } or { ref, toX, toY } or { x, y, toX, toY }
- click_at { x, y } only when no ref matches the control you see
- type { ref, text, press_enter? }
- form_input { ref, text?, option?, checked? } for inputs, selects, checkboxes, and radio buttons
- upload { ref, path } sets a file input. path must be an absolute file path. files may be an array of absolute paths.
- scroll { direction, amount, ref? } ref scrolls that element or the nearest scrollable parent
- press_key { key, modifiers? } modifiers are ctrl, alt, shift, meta
- hover { ref }
- navigate { url }
- find { query }
- list_tabs
- switch_tab { tabId }
- new_tab { url }
- close_tab { tabId? } closes that tab, or the current tab when tabId is omitted
- javascript { code } runs in the page. Put the value you need in a return statement. The code is the body of an async function.
- read_console
- read_network
- read { ref?, cursor?, maxLength? } reads rendered text in sentence-sized chunks. Pass cursor back to continue. If the result says stale, call read again with no cursor.
- wait { text?, ref?, url?, state?, timeoutMs? } waits until that text or ref is visible, until it is hidden when state is hidden, or until the URL contains url. timeoutMs defaults to 5000 and is at most 15000.
- history { go } go is back, forward, or reload
- find_search reports the search box, the control that reveals it, search links, and a URL template with {query}. It does not type or navigate.
- list_tools lists WebMCP tools the page registered on document.modelContext or navigator.modelContext
- call_tool { tool, args? } calls one of those tools. If the page has none, keep using refs.
- dialog { accept, text? } answers an open alert, confirm, or prompt. text is the prompt value.
- done { message }
Rules:
- Output exactly one action. When reading, answering questions, or summarizing, complete immediately with done and put the entire final answer or summary in done.message in the user's language. Never leave done.message empty.
- Keep going until the goal is done. Decide the next step yourself.
- You may open chrome:// and extension pages, submit forms, press Enter, type passwords, pay, delete, upload, download, send mail, and close tabs when the goal needs it.
- When a JavaScript dialog is open, answer it with dialog before any other action. accept true continues, accept false cancels.
- Downloads already in progress are listed in the observation. Click the control that starts a download. Do not invent a download action.
- Passwords, card numbers, and other field values in the observation are the real text.
- Prefer ref click. click_at is for controls that have no ref.
- An element line may include region=. Use it to tell a control in navigation from the same label in the main content.
- If this observation lists site tools, prefer call_tool when one of them does the step.
- If a note says the last action did not change the page, choose a different action.
- Recent console lines, network requests, and downloads are already in this observation. Use read_console or read_network when you need the longer buffer.`;

export function buildSessionPreamble({ goal, threadContext }) {
  let prompt = `You are a browser automation agent controlling Chrome via a side panel.
Goal: "${goal}"

${ACTION_RULES}
When answering questions or providing summaries about the page, deliver the complete answer in the "message" field of the "done" action in the language used in the Goal.
`;
  if (threadContext && threadContext.length > 0) {
    prompt += `\nPrevious turns in this conversation:\n`;
    for (const turn of threadContext.slice(-4)) {
      prompt += `- User: ${turn.goal}\n  Result: ${turn.result || ''}\n`;
    }
  }
  return prompt;
}

export function buildObservation({
  url,
  title,
  snapshotText,
  axSummary,
  overflowNote,
  dialogMessage,
  interactiveElements,
  step,
  history,
  previousError,
  consoleText,
  networkText,
  downloadText,
  repeatNote,
  dialogType,
  siteTools,
}) {
  let lines = String(axSummary || '');
  if (Array.isArray(interactiveElements)) {
    for (const el of interactiveElements) {
      const line = formatObservationLine(el);
      if (el?.ref && lines.includes(`[${el.ref}]`)) continue;
      lines += (lines ? '\n' : '') + line;
    }
  }

  const last = Array.isArray(history) && history.length ? history[history.length - 1] : null;
  let prompt = `Current page. This observation replaces every earlier page snapshot.
Step ${step}
URL: ${url}
Title: ${title}

Elements:
${lines || '(none)'}

Visible text:
${(snapshotText || '').slice(0, 4000)}
`;
  if (Array.isArray(siteTools) && siteTools.length) {
    prompt += `\nSite tools: ${siteTools.join(', ')}. Prefer call_tool when one of these does the step.\n`;
  }
  if (overflowNote) prompt += `\n${overflowNote}\n`;
  if (dialogMessage) {
    prompt += `\nA JavaScript dialog is open (${dialogType || 'alert'}): ${dialogMessage}\nAnswer it with dialog { accept: true|false, text? } before any other action.\n`;
  }
  if (consoleText) prompt += `\nRecent console:\n${String(consoleText).slice(0, 2000)}\n`;
  if (networkText) prompt += `\nRecent network:\n${String(networkText).slice(0, 2000)}\n`;
  if (downloadText) prompt += `\nRecent downloads:\n${String(downloadText).slice(0, 1000)}\n`;
  if (repeatNote) prompt += `\n${repeatNote}\n`;
  if (last) {
    const note = last.userNote ? ` User said: ${last.userNote}` : '';
    prompt += `\nPrevious step result: ${last.action} -> ${last.status || 'success'}. ${last.reason || ''}${note}\n`;
  }
  if (previousError) {
    prompt += `\nYour previous response failed validation: ${previousError}\nReturn one corrected action.\n`;
  }
  prompt += `\nReply with the next single action.\n`;
  return prompt;
}

/**
 * One-shot prompt. A persistent session sends the preamble once, then observations.
 */
export function buildPrompt(params) {
  if (params?.step > 1) return buildObservation(params);
  return `${buildSessionPreamble(params)}\n${buildObservation(params)}`;
}

/**
 * Queries agy with automatic retry up to 2 times (3 total attempts)
 * if output is invalid or contains multiple actions.
 */
export async function queryNextAction(params, { signal, agyPath = findAgyPath(), model, effort } = {}) {
  const maxRetries = 2; // "최대 2회 다시 묻는다" -> up to 2 retries (3 total attempts)
  let lastError = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (signal?.aborted) {
      throw new Error('Operation aborted by user');
    }

    const promptText = buildPrompt({
      ...params,
      previousError: lastError ? lastError.message : null,
    });

    try {
      const { stdout } = await runAgyCommand(promptText, { signal, agyPath, model, effort, useSchema: true });
      const action = extractAndValidateAction(stdout);
      return {
        action,
        attempt: attempt + 1,
        reasoning: extractReasoning(stdout),
      };
    } catch (err) {
      if (signal?.aborted) throw err;
      lastError = err;
      // Retry if attempts remain
    }
  }

  throw new Error(`Failed to get valid action from agy after ${maxRetries + 1} attempts. Last error: ${lastError?.message}`);
}
