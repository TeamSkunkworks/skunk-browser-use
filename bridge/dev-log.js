import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

const UNSAFE_CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const seenPreambles = new Set();
let writeWarningLogged = false;

export function isDevMode(env = process.env) {
  return /^(1|true)$/i.test(String(env.AGY_BRIDGE_DEV || '').trim());
}

export function devLogFilePath(env = process.env) {
  return String(env.AGY_BRIDGE_DEV_LOG || '').trim();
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
  if (context.conversationId) entry.conversationId = String(context.conversationId);

  if (kind === 'stdin.preamble') {
    const hash = crypto.createHash('sha256').update(rawText, 'utf8').digest('hex').slice(0, 16);
    entry.hash = hash;
    entry.length = rawText.length;
    if (seenPreambles.has(hash)) {
      entry.omitted = true;
    } else {
      seenPreambles.add(hash);
      entry.text = text;
    }
  } else if (context.data == null) {
    entry.text = text;
  }

  if (context.data !== undefined) {
    entry.data = context.data;
  }
  if (kind === 'action' || kind === 'error') {
    for (const key of ['model', 'effort', 'scope', 'usage', 'timings']) {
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

  const line = JSON.stringify(entry);
  try {
    const resolvedPath = path.resolve(filePath);
    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
    fs.appendFileSync(resolvedPath, line + '\n', 'utf8');
  } catch (err) {
    if (!writeWarningLogged) {
      writeWarningLogged = true;
      console.warn(`[Bridge][dev] Failed to write dev log to ${filePath}:`, err?.message || err);
    }
  }
}
