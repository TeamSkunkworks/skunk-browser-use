import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

const UNSAFE_CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const DEV_LOG_MAX_BYTES_DEFAULT = 20 * 1024 * 1024;
const SEEN_PREAMBLES_LIMIT = 500;
const seenPreambles = new Set();
let writeWarningLogged = false;

export function isDevMode(env = process.env) {
  return /^(1|true)$/i.test(String(env.AGY_BRIDGE_DEV || '').trim());
}

export function devLogFilePath(env = process.env) {
  return String(env.AGY_BRIDGE_DEV_LOG || '').trim();
}

export function devLogMaxBytes(env = process.env) {
  const configured = Number.parseInt(env.AGY_BRIDGE_DEV_LOG_MAX_BYTES || '', 10);
  return Number.isSafeInteger(configured) && configured > 0 ? configured : DEV_LOG_MAX_BYTES_DEFAULT;
}

function rotateDevLogIfNeeded(resolvedPath, incomingBytes, maxBytes) {
  let size = 0;
  try {
    size = fs.statSync(resolvedPath).size;
  } catch {
    return;
  }
  if (size + incomingBytes <= maxBytes) return;
  fs.renameSync(resolvedPath, `${resolvedPath}.1`);
}

function rememberPreamble(hash) {
  if (seenPreambles.size >= SEEN_PREAMBLES_LIMIT) seenPreambles.delete(seenPreambles.values().next().value);
  seenPreambles.add(hash);
}

export function resetDevLog() {
  seenPreambles.clear();
  writeWarningLogged = false;
}

export function printableText(text) {
  return String(text)
    .split(/\r?\n/)
    .map((line) => line.replace(UNSAFE_CONTROL_CHARS, (ch) => `\\x${ch.charCodeAt(0).toString(16).padStart(2, '0')}`))
    .join('\n');
}

function inferKind(title) {
  if (typeof title !== 'string') return 'log';
  if (title.startsWith('agy stdin (preamble)')) return 'stdin.preamble';
  if (title.startsWith('agy stdin (observation)')) return 'stdin.observation';
  if (title.startsWith('agy stdin (retry)')) return 'stdin.retry';
  if (title.startsWith('agy stdin (goal)')) return 'stdin.goal';
  if (title.startsWith('agy reasoning')) return 'reasoning';
  if (title.startsWith('agy action')) return 'action';
  if (title.startsWith('agy rejected')) return 'rejected';
  if (title.includes('failed') || title.includes('aborted') || title.includes('error')) return 'error';
  return 'log';
}

function formatTitleFromContext(context) {
  const step = context.step ?? '?';
  const attempt = context.attempt ?? 1;
  switch (context.kind) {
    case 'stdin.preamble':
      return 'agy stdin (preamble)';
    case 'stdin.observation':
      return 'agy stdin (observation)';
    case 'stdin.goal':
      return 'agy stdin (goal)';
    case 'stdin.retry':
      return 'agy stdin (retry)';
    case 'reasoning': {
      const tokens = Number(context.tokens) || 0;
      const suffix = tokens > 0 ? ` (thinking ${tokens} tokens)` : '';
      return context.streamed === false
        ? `agy reasoning not streamed${suffix}`
        : `agy reasoning${suffix}`;
    }
    case 'action':
      return `agy action (step ${step}, attempt ${attempt})`;
    case 'rejected':
      return `agy rejected (step ${step}, attempt ${attempt})`;
    case 'error':
      return `step ${context.aborted ? 'aborted' : 'failed'} (step ${step})`;
    default:
      return context.kind || 'log';
  }
}

export function devLog(titleOrContext, body = '', extraContext, env = process.env) {
  if (!isDevMode(env)) return;

  let title;
  let context;
  if (typeof titleOrContext === 'object' && titleOrContext !== null) {
    context = { ...titleOrContext, ...extraContext };
    title = formatTitleFromContext(context);
  } else {
    title = String(titleOrContext);
    context = extraContext && typeof extraContext === 'object' ? extraContext : {};
  }

  if (context.step === undefined) {
    const stepMatch = title.match(/\bstep\s+(\d+)/i);
    if (stepMatch) context.step = Number(stepMatch[1]);
  }
  if (context.attempt === undefined) {
    const attemptMatch = title.match(/\battempt\s+(\d+)/i);
    if (attemptMatch) context.attempt = Number(attemptMatch[1]);
  }

  const rawText = String(body);
  const text = printableText(rawText);

  if (context.toConsole !== false) {
    console.log(text ? `[Bridge][dev] ${title}\n${text}` : `[Bridge][dev] ${title}`);
  }

  const filePath = devLogFilePath(env);
  if (!filePath) return;

  const kind = context.kind || inferKind(title);
  const entry = {
    ts: new Date().toISOString(),
    runId: context.runId ? String(context.runId) : null,
    step: Number.isInteger(Number(context.step)) ? Number(context.step) : null,
    attempt: Number.isInteger(Number(context.attempt)) ? Number(context.attempt) : null,
    kind,
  };
  if (context.requestId) entry.requestId = context.requestId;
  if (context.conversationId) entry.conversationId = String(context.conversationId);
  if (context.backend && context.backend !== 'agy') entry.backend = context.backend;

  if (kind === 'stdin.preamble') {
    const hash = crypto.createHash('sha256').update(rawText, 'utf8').digest('hex').slice(0, 16);
    entry.hash = hash;
    entry.length = rawText.length;
    if (seenPreambles.has(hash)) {
      entry.omitted = true;
    } else {
      rememberPreamble(hash);
      entry.text = text;
    }
  } else if (context.data == null) {
    entry.text = text;
  }

  if (context.data !== undefined) {
    entry.data = context.data;
  }
  if (kind === 'action' || kind === 'error' || kind === 'query.attempt') {
    for (const key of ['backend', 'model', 'effort', 'scope', 'usage', 'timings']) {
      if (context[key] !== undefined) entry[key] = context[key];
    }
  }
  if (context.tokens !== undefined) {
    entry.tokens = context.tokens;
  }
  if (context.streamed !== undefined) {
    entry.streamed = context.streamed;
  }
  if (context.aborted !== undefined) {
    entry.aborted = context.aborted;
  }

  const serialized = JSON.stringify(entry) + '\n';
  try {
    const resolvedPath = path.resolve(filePath);
    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
    try {
      rotateDevLogIfNeeded(resolvedPath, Buffer.byteLength(serialized, 'utf8'), devLogMaxBytes(env));
    } catch (err) {
      if (!writeWarningLogged) {
        writeWarningLogged = true;
        console.warn(`[Bridge][dev] Failed to rotate dev log at ${filePath}:`, err?.message || err);
      }
    }
    fs.appendFileSync(resolvedPath, serialized, 'utf8');
  } catch (err) {
    if (!writeWarningLogged) {
      writeWarningLogged = true;
      console.warn(`[Bridge][dev] Failed to write dev log to ${filePath}:`, err?.message || err);
    }
  }
}
