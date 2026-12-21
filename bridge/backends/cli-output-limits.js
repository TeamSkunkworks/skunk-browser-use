import { StringDecoder } from 'node:string_decoder';

export const STREAM_LINE_LIMIT = 1024 * 1024;
export const REASONING_TURN_LIMIT = 64 * 1024;
export const STATUS_DIAGNOSTIC_LIMIT = 64 * 1024;
export const STATUS_MODELS_LIMIT = 512;
export const STATUS_MODEL_LINE_LIMIT = 4096;

export function appendBoundedText(current, chunk, limit) {
  if (!chunk || limit <= 0 || current.length >= limit) return current;
  const remaining = limit - current.length;
  return chunk.length <= remaining ? current + chunk : current + chunk.slice(0, remaining);
}

export function createReasoningBuffer(limit = REASONING_TURN_LIMIT, separator = '\n') {
  let chunks = [];
  let length = 0;

  return {
    push(text) {
      if (typeof text !== 'string' || !text || limit <= 0 || length >= limit) return;
      const separatorLength = chunks.length > 0 ? separator.length : 0;
      const remaining = limit - length - separatorLength;
      if (remaining <= 0) {
        length = limit;
        return;
      }
      const next = text.length <= remaining ? text : text.slice(0, remaining);
      chunks.push(next);
      length += separatorLength + next.length;
    },
    flush() {
      const value = chunks.join(separator).trim();
      chunks = [];
      length = 0;
      return value;
    },
    clear() {
      chunks = [];
      length = 0;
    },
  };
}

function lineBreakAt(buffer, from) {
  const start = from > 0 ? from : 0;
  const lf = buffer.indexOf('\n', start);
  if (lf === -1) return -1;
  return lf > start && buffer[lf - 1] === '\r' ? lf - 1 : lf;
}

export function createBoundedLineReader({ onLine, onLimitExceeded, maxLineLength = STREAM_LINE_LIMIT }) {
  const decoder = new StringDecoder('utf8');
  let parts = [];
  let lineLength = 0;
  let pendingCr = false;
  let exceeded = false;

  function failLimit() {
    if (exceeded) return;
    exceeded = true;
    parts = [];
    lineLength = 0;
    pendingCr = false;
    onLimitExceeded?.(maxLineLength);
  }

  function appendPart(text) {
    if (!text) return true;
    if (lineLength + text.length > maxLineLength) {
      failLimit();
      return false;
    }
    parts.push(text);
    lineLength += text.length;
    return true;
  }

  function emitLine(piece) {
    if (lineLength + piece.length > maxLineLength) {
      failLimit();
      return false;
    }
    const line = parts.length === 0 ? piece : parts.join('') + piece;
    parts = [];
    lineLength = 0;
    onLine(line);
    return !exceeded;
  }

  function pushText(incoming) {
    if (!incoming || exceeded) return;
    let text = incoming;
    if (pendingCr) {
      pendingCr = false;
      if (text[0] === '\n') {
        if (!emitLine('')) return;
        text = text.slice(1);
        if (!text) return;
      } else if (!appendPart('\r')) {
        return;
      }
    }
    let start = 0;
    let idx = lineBreakAt(text, start);
    while (idx !== -1) {
      const piece = text.slice(start, idx);
      if (!emitLine(piece)) return;
      start = idx + (text[idx] === '\r' ? 2 : 1);
      if (start >= text.length) return;
      idx = lineBreakAt(text, start);
    }
    const tail = text.slice(start);
    if (!tail) return;
    if (tail.endsWith('\r')) {
      const head = tail.slice(0, -1);
      if (head && !appendPart(head)) return;
      pendingCr = true;
    } else {
      appendPart(tail);
    }
  }

  return {
    push(chunk) {
      if (exceeded || chunk == null) return;
      const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
      pushText(text);
    },
    end() {
      if (exceeded) return;
      pushText(decoder.end());
      if (exceeded) return;
      if (pendingCr) {
        pendingCr = false;
        if (!appendPart('\r')) return;
      }
      if (parts.length > 0) {
        emitLine('');
      }
    },
    reset() {
      parts = [];
      lineLength = 0;
      pendingCr = false;
      exceeded = false;
    },
    get exceeded() {
      return exceeded;
    },
  };
}
