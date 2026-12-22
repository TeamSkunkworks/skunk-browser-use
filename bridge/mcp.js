import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { isMainModule } from './core/main-module.js';
import { getSharedTokenFile, readSharedToken, TOKEN_READY_WAIT_MS } from './core/auth.js';
import { MCP_READ_TIMEOUT_MS, MCP_RUN_TIMEOUT_MS } from './mcp/mcp-hub.js';
import { isRpcMessageObject, isRpcRequest } from './mcp/mcp-protocol.js';
import { rpcError } from '../extension/mcp/mcp-shared.js';

const CONNECT_TIMEOUT_MS = 5000;
const RPC_RESPONSE_LIMIT = 4 * 1024 * 1024;
const RPC_RESPONSE_LIMIT_ERROR = '브리지 응답이 크기 상한을 초과했습니다.';
const STDIO_WRITE_MAX_STALLS = 100;
export const STDIO_BODY_LIMIT = 65536;
export const STDIO_HEADER_LIMIT = 8192;

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function bridgeHost() {
  const host = process.env.AGY_BRIDGE_HOST || '127.0.0.1';
  if (host === '0.0.0.0' || host === '::') return '127.0.0.1';
  return host;
}

function bridgePort() {
  const port = Number.parseInt(process.env.AGY_BRIDGE_PORT || '8765', 10);
  return Number.isInteger(port) && port > 0 ? port : 8765;
}

function loadToken() {
  const fromEnv = process.env.AGY_BRIDGE_TOKEN;
  if (typeof fromEnv === 'string' && fromEnv.trim()) return fromEnv.trim();
  const file = getSharedTokenFile();
  if (!fs.existsSync(file)) {
    process.stderr.write(`공유 토큰 파일(${file})을 찾을 수 없어 브리지 시작을 잠시 기다립니다...\n`);
  }
  const saved = readSharedToken(file, { retryMissing: true, maxWaitMs: TOKEN_READY_WAIT_MS });
  if (saved.state === 'valid') return saved.token;
  if (saved.state === 'missing') {
    fail('공유 토큰을 읽지 못했습니다. 브리지를 먼저 실행하거나 AGY_BRIDGE_TOKEN을 설정하세요.');
  }
  if (saved.state === 'error') {
    fail(`공유 토큰 파일을 읽지 못했습니다. ${file} 권한과 내용을 확인하세요.`);
  }
  fail(`공유 토큰 파일이 불완전합니다. ${file}을 확인하거나 브리지를 다시 실행하세요.`);
  return '';
}

function createMessageWriter() {
  let output = Promise.resolve();
  let closed = false;
  return (message) => {
    if (closed) return;
    const json = JSON.stringify(message);
    const task = output.then(async () => {
       if (closed) return;
      const frame = Buffer.from(`${json}\n`);
      let stalls = 0;
      for (let offset = 0; offset < frame.length;) {
        const written = await new Promise((resolve, reject) => {
          fs.write(1, frame, offset, frame.length - offset, null, (err, bytes) => {
            if (err && err.code !== 'EAGAIN' && err.code !== 'EINTR') reject(err);
            else resolve(err ? 0 : bytes);
          });
         });
        if (written) {
          offset += written;
          stalls = 0;
        } else {
          if (++stalls >= STDIO_WRITE_MAX_STALLS) {
            throw new Error('MCP stdout write failed: no progress after repeated attempts');
          }
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
      }
    });
    output = task.catch(() => { closed = true; });
    return task;
  };
}

function expectsResponse(message) {
  return isRpcMessageObject(message)
    && Object.prototype.hasOwnProperty.call(message, 'id');
}

function withRequestId(response, message) {
  return isRpcMessageObject(response) && response.id === null && expectsResponse(message)
    ? { ...response, id: message.id }
    : response;
}

const INVALID_HEADER_MESSAGE = '브리지 토큰이나 프로토콜 버전에 헤더로 보낼 수 없는 문자가 있습니다. 설정을 확인하세요.';

function hasInvalidHeaderCharacter(value) {
  try {
    return /[^\t\x20-\x7e\x80-\xff]/.test(String(value));
  } catch {
    return true;
  }
}

function isSpace(byte) {
  return byte === 0x20 || byte === 0x09 || byte === 0x0d || byte === 0x0a;
}

function headerEnd(buffer) {
  let best = null;
  for (const sep of ['\r\n\r\n', '\n\r\n', '\r\n\n', '\n\n']) {
    const end = buffer.indexOf(sep);
    if (end !== -1 && (!best || end < best.end || (end === best.end && sep.length > best.sep))) {
      best = { end, sep: sep.length };
    }
  }
  return best;
}

const HEADER_SCAN_LINE_LIMIT = STDIO_BODY_LIMIT;

function isHeaderLine(text) {
  return /^[A-Za-z][A-Za-z0-9-]*\s*:/.test(text);
}

function parseDeclaredLength(text, truncated = false) {
  const match = /^\s*content-length\s*:/i.exec(text);
  if (!match) return null;
  let index = match[0].length;
  while (text[index] === ' ' || text[index] === '\t') index += 1;
  if (index >= text.length || text[index] < '0' || text[index] > '9') return { trusted: false, length: null };
  let significant = '';
  let significantDigits = 0;
  while (index < text.length && text[index] >= '0' && text[index] <= '9') {
    if (significantDigits > 0 || text[index] !== '0') {
      significantDigits += 1;
      if (significant.length < 17) significant += text[index];
    }
    index += 1;
  }
  if (truncated || index !== text.length) return { trusted: false, length: null };
  if (significantDigits > 16) return { trusted: false, length: null };
  const length = significant ? Number(significant) : 0;
  return Number.isSafeInteger(length) ? { trusted: true, length } : { trusted: false, length: null };
}

function createHeaderScan() {
  return {
    declaredSeen: false,
    declaredTrusted: false,
    declaredLength: null,
    line: Buffer.alloc(0),
    lineTruncated: false,
  };
}

function addHeaderLineFragment(scan, fragment) {
  if (!fragment.length) return;
  if (scan.line.length >= HEADER_SCAN_LINE_LIMIT) {
    scan.lineTruncated = true;
    return;
  }
  const room = HEADER_SCAN_LINE_LIMIT - scan.line.length;
  if (fragment.length > room) {
    scan.line = Buffer.concat([scan.line, fragment.subarray(0, room)]);
    scan.lineTruncated = true;
    return;
  }
  scan.line = scan.line.length ? Buffer.concat([scan.line, fragment]) : Buffer.from(fragment);
}

function finishHeaderLine(scan) {
  const text = scan.line.toString('utf8').replace(/\r$/, '').trim();
  const truncated = scan.lineTruncated;
  if (text && !scan.declaredSeen) {
    const declared = parseDeclaredLength(text, truncated);
    if (declared) {
      scan.declaredSeen = true;
      scan.declaredTrusted = declared.trusted;
      scan.declaredLength = declared.trusted ? declared.length : null;
    }
  }
  scan.line = Buffer.alloc(0);
  scan.lineTruncated = false;
  return { blank: !text, text, truncated };
}

function* headerLines(buffer, limit = buffer.length) {
  let start = 0;
  while (start < limit) {
    const nl = buffer.indexOf(0x0a, start);
    const end = nl === -1 || nl >= limit ? limit : nl;
    yield { start, end, complete: end !== limit, bytes: buffer.subarray(start, end) };
    start = end + 1;
  }
}

function scanHeaderFields(buffer, limit, includeLastLine) {
  let declared = null;
  for (const { start, complete, bytes } of headerLines(buffer, limit)) {
    if (!complete && !includeLastLine) break;
    const line = bytes.toString('utf8').trim();
    if (!line) continue;
    if (!isHeaderLine(line)) return { declared, badStart: start };
    if (!declared) declared = parseDeclaredLength(line);
  }
  return { declared, badStart: -1 };
}

function headerScanFromBuffer(buffer) {
  const scan = createHeaderScan();
  for (const { complete, bytes } of headerLines(buffer)) {
    addHeaderLineFragment(scan, bytes);
    if (complete) finishHeaderLine(scan);
  }
  return scan;
}

export function takeStdioMessages(buffer, {
  bodyLimit = STDIO_BODY_LIMIT,
  headerLimit = STDIO_HEADER_LIMIT,
} = {}) {
  const messages = [];
  const errors = [];
  let skipBytes = 0;
  let skipUntilNewline = false;
  let skipHeader = false;
  let headerScan = null;
  let needBytes = 0;
  let rest = buffer;
  while (rest.length) {
    let start = 0;
    while (start < rest.length && isSpace(rest[start])) start += 1;
    if (start === rest.length) {
      rest = Buffer.alloc(0);
      break;
    }
    const head = rest[start];
    if (head === 0x7b || head === 0x5b) {
      const nl = rest.indexOf(0x0a, start);
      if (nl === -1) {
        if (rest.length - start > bodyLimit) {
          errors.push('Request too large');
          skipUntilNewline = true;
          rest = Buffer.alloc(0);
        }
        break;
      }
      if (nl - start > bodyLimit) {
        errors.push('Request too large');
        rest = rest.subarray(nl + 1);
        continue;
      }
      const line = rest.subarray(start, nl).toString('utf8').replace(/\r$/, '').trim();
      rest = rest.subarray(nl + 1);
      if (line) messages.push(line);
      continue;
    }
    const framed = rest.subarray(start);
    const sep = headerEnd(framed);
    if (sep) {
      const { declared, badStart } = scanHeaderFields(framed, sep.end, true);
      if (badStart === -1 || declared) {
        const bodyStart = start + sep.end + sep.sep;
        if (sep.end > headerLimit) {
          errors.push('Header too large');
          if (!declared) {
            rest = rest.subarray(bodyStart);
            continue;
          }
          if (declared.trusted) {
            const available = rest.length - bodyStart;
            if (available >= declared.length) {
              rest = rest.subarray(bodyStart + declared.length);
              continue;
            }
            skipBytes = declared.length - available;
            rest = Buffer.alloc(0);
            break;
          }
          const nl = rest.indexOf(0x0a, bodyStart);
          if (nl === -1) {
            skipUntilNewline = true;
            rest = Buffer.alloc(0);
            break;
          }
          rest = rest.subarray(nl + 1);
          continue;
        }
        if (!declared) {
          rest = rest.subarray(bodyStart);
          continue;
        }
        if (!declared.trusted) {
          errors.push('Request too large');
          const nl = rest.indexOf(0x0a, bodyStart);
          if (nl === -1) {
            skipUntilNewline = true;
            rest = Buffer.alloc(0);
            break;
          }
          rest = rest.subarray(nl + 1);
          continue;
        }
        if (declared.length > bodyLimit) {
          errors.push('Request too large');
          const available = rest.length - bodyStart;
          if (available >= declared.length) {
            rest = rest.subarray(bodyStart + declared.length);
            continue;
          }
          skipBytes = declared.length - available;
          rest = Buffer.alloc(0);
          break;
        }
        if (rest.length < bodyStart + declared.length) {
          needBytes = bodyStart + declared.length;
          break;
        }
        messages.push(rest.subarray(bodyStart, bodyStart + declared.length).toString('utf8'));
        rest = rest.subarray(bodyStart + declared.length);
        continue;
      }
    }
    const { declared, badStart } = scanHeaderFields(framed, framed.length, false);
    if (badStart !== -1 && !declared) {
      if (badStart > 0) {
        if (badStart > headerLimit) errors.push('Header too large');
        rest = rest.subarray(start + badStart);
        continue;
      }
      const nl = framed.indexOf(0x0a);
      const line = framed.subarray(0, nl).toString('utf8').replace(/\r$/, '').trim();
      if (nl > headerLimit) errors.push('Header too large');
      else if (line) messages.push(line);
      rest = rest.subarray(start + nl + 1);
      continue;
    }
    if (framed.length <= headerLimit) break;
    errors.push('Header too large');
    skipHeader = true;
    headerScan = headerScanFromBuffer(framed);
    if (headerScan.declaredSeen && headerScan.declaredTrusted) skipBytes = headerScan.declaredLength;
    else if (headerScan.declaredSeen) skipUntilNewline = true;
    rest = Buffer.alloc(0);
    break;
  }
  return { messages, rest, errors, skipBytes, skipUntilNewline, skipHeader, headerScan, needBytes };
}

export function postRpc(token, message, onNotification = () => {}, {
  protocolVersion,
  signal,
  stdioScope,
  timeoutMs = CONNECT_TIMEOUT_MS + (message?.method === 'tools/call'
    && (message.params?.name === 'run_goal' || message.params?.name === 'run_shortcut')
    ? MCP_RUN_TIMEOUT_MS : MCP_READ_TIMEOUT_MS),
} = {}) {
  const respond = expectsResponse(message);
  const failedToBuild = () => respond
    ? rpcError(message.id, -32000, '브리지 요청을 만들지 못했습니다. 브리지 주소와 토큰 설정을 확인하세요.')
    : null;
  if (hasInvalidHeaderCharacter(token)
    || (protocolVersion !== undefined && hasInvalidHeaderCharacter(protocolVersion))) {
    return Promise.resolve(respond ? rpcError(message.id, -32000, INVALID_HEADER_MESSAGE) : null);
  }
  let body;
  try {
    body = JSON.stringify(message);
  } catch {
    return Promise.resolve(failedToBuild());
  }
  if (typeof body !== 'string') return Promise.resolve(failedToBuild());
  const host = bridgeHost();
  const port = bridgePort();
  return new Promise((resolve) => {
    let req;
    const cancel = () => {
      void postRpc(token, {
        jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: message.id },
      }, undefined, { protocolVersion, stdioScope });
    };
    const finish = (response) => {
      signal?.removeEventListener('abort', cancel);
      clearTimeout(connectTimer);
      clearTimeout(requestTimer);
      resolve(response);
    };
    const expire = (reason) => {
      finish(respond ? rpcError(message.id, -32000, reason) : null);
      req.destroy();
    };
    try {
      req = http.request({
        hostname: host,
        port,
        path: '/mcp',
        method: 'POST',
        signal: stdioScope ? undefined : signal,
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${token}`,
          ...(protocolVersion === undefined ? {} : { 'mcp-protocol-version': protocolVersion }),
          ...(stdioScope === undefined ? {} : { 'x-mcp-stdio-request': stdioScope }),
        },
      }, (res) => {
        if (String(res.headers['content-type'] || '').split(';')[0].trim() === 'text/event-stream') {
          if (stdioScope && signal) {
            if (signal.aborted) cancel();
            else signal.addEventListener('abort', cancel, { once: true });
          }
          res.setEncoding('utf8');
          let buffer = '';
          let bufferedBytes = 0;
          let response = null;
          let malformed = false;
          const progressToken = message.params?._meta?.progressToken;
          const consume = (event) => {
            const data = event.split(/\r?\n/).filter((line) => line.startsWith('data:'))
              .map((line) => line.slice(5).replace(/^ /, '')).join('\n');
            if (!data) return;
            try {
              const value = JSON.parse(data);
              if (!isRpcMessageObject(value) || value.jsonrpc !== '2.0') { malformed = true; return; }
              if (Object.hasOwn(value, 'id')) {
                if (respond && value.id === message.id) response = value;
              } else if (respond && progressToken !== undefined && value.method === 'notifications/progress'
                && value.params?.progressToken === progressToken) onNotification(value);
            } catch { malformed = true; }
          };
          res.on('data', (chunk) => {
            buffer += chunk;
            bufferedBytes += Buffer.byteLength(chunk);
            let match;
            while ((match = /\r?\n\r?\n/.exec(buffer))) {
              const event = buffer.slice(0, match.index);
              const frameBytes = Buffer.byteLength(event) + match[0].length;
              if (frameBytes > RPC_RESPONSE_LIMIT) return expire(RPC_RESPONSE_LIMIT_ERROR);
              consume(event);
              buffer = buffer.slice(match.index + match[0].length);
              bufferedBytes -= frameBytes;
            }
            if (bufferedBytes > RPC_RESPONSE_LIMIT) expire(RPC_RESPONSE_LIMIT_ERROR);
          });
          res.on('end', () => {
            if (buffer.trim()) consume(buffer);
            finish(response || (respond ? rpcError(message.id, -32000, malformed
              ? '브리지 응답을 해석하지 못했습니다.' : '브리지 응답이 완료되지 않았습니다.') : null));
          });
        } else {
          const chunks = [];
          let bytes = 0;
          res.on('data', (chunk) => {
            if (chunk.length > RPC_RESPONSE_LIMIT - bytes) return expire(RPC_RESPONSE_LIMIT_ERROR);
            bytes += chunk.length;
            chunks.push(chunk);
          });
          res.on('end', () => {
            const text = Buffer.concat(chunks, bytes).toString('utf8');
            if (!text.trim()) {
              if (res.statusCode && res.statusCode >= 400) {
                const statusText = res.statusMessage ? ` ${res.statusMessage}` : '';
                finish(respond ? rpcError(message.id, -32000, `브리지 HTTP 오류 (${res.statusCode}${statusText}).`) : null);
                return;
              }
              finish(respond ? rpcError(message.id, -32000, '브리지 응답이 비어 있습니다.') : null);
              return;
            }
            try { finish(withRequestId(JSON.parse(text), message)); } catch {
              if (res.statusCode && res.statusCode >= 400) {
                const statusText = res.statusMessage ? ` ${res.statusMessage}` : '';
                const snippet = text.trim().slice(0, 200);
                finish(respond ? rpcError(message.id, -32000, `브리지 HTTP 오류 (${res.statusCode}${statusText}): ${snippet}`) : null);
                return;
              }
              finish(respond ? rpcError(message.id, -32000, '브리지 응답을 해석하지 못했습니다.') : null);
            }
          });
        }
        res.on('error', () => finish(respond ? rpcError(message.id, -32000, '브리지 연결이 끊어졌습니다.') : null));
      });
    } catch {
      resolve(failedToBuild());
      return;
    }
    const connectTimer = setTimeout(() => expire('브리지 연결 시간이 초과되었습니다.'), CONNECT_TIMEOUT_MS);
    const requestTimer = setTimeout(() => expire('브리지 응답 시간이 초과되었습니다.'), timeoutMs);
    req.once('socket', (socket) => {
      if (socket.connecting) socket.once('connect', () => clearTimeout(connectTimer));
      else clearTimeout(connectTimer);
    });
    req.on('error', () => {
      finish(respond ? rpcError(message.id, -32000, '브리지에 연결할 수 없습니다. npm start로 브리지를 실행하세요.') : null);
    });
    try {
      req.end(body);
    } catch {
      finish(failedToBuild());
    }
  });
}

export async function runMcpStdio({
  input = process.stdin,
  token = loadToken(),
  post = (message, onNotification, options) => postRpc(token, message, onNotification, options),
  write = createMessageWriter(),
} = {}) {
  let chunks = [];
  let pendingBytes = 0;
  let skipBytes = 0;
  let skipUntilNewline = false;
  let skipHeader = false;
  let headerScan = null;
  let needBytes = 0;
  let protocolVersion;
  let chain = Promise.resolve();
  const inflight = new Set();
  const activeRequests = new Map();
  const logError = (err) => {
    const detail = `${err?.message || err}`;
    const secret = typeof token === 'string' && token.length >= 8 ? token : '';
    try {
      process.stderr.write(`${secret && detail.includes(secret) ? detail.split(secret).join('***') : detail}\n`);
    } catch {
      return;
    }
  };
  const emit = (message) => {
    try {
      const result = write(message);
      if (result?.then) {
        const task = Promise.resolve(result).catch(logError).finally(() => inflight.delete(task));
        inflight.add(task);
      }
    } catch (err) {
      logError(err);
    }
  };
  const handleText = (text) => {
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      emit(rpcError(null, -32700, 'Parse error'));
      return;
    }
    if (!isRpcRequest(message)) {
      emit(rpcError(null, -32600, 'Invalid Request'));
      return;
    }
    if (message.method === 'notifications/cancelled' && !expectsResponse(message)) {
      const id = message.params?.requestId;
      const active = activeRequests.get(id);
      if (active) {
        activeRequests.delete(id);
        active.abort();
      }
      return;
    }
    if (expectsResponse(message) && activeRequests.has(message.id)) {
      emit(rpcError(null, -32600, 'Request ID already in use'));
      return;
    }
    const active = expectsResponse(message) ? new AbortController() : null;
    const execution = message.method === 'tools/call'
      && (message.params?.name === 'run_goal' || message.params?.name === 'run_shortcut');
    if (active) activeRequests.set(message.id, active);
    const task = Promise.resolve().then(async () => {
      if (active?.signal.aborted) return;
      const response = await post(message, (notification) => {
        const progressToken = message.params?._meta?.progressToken;
        if (active && progressToken !== undefined && !active.signal.aborted
          && notification?.jsonrpc === '2.0' && notification.method === 'notifications/progress'
          && notification.params?.progressToken === progressToken) emit(notification);
      }, {
        protocolVersion: message.method === 'initialize' ? undefined : protocolVersion,
        signal: active?.signal,
        ...(execution && active ? { stdioScope: randomBytes(16).toString('hex') } : {}),
      });
      if (active?.signal.aborted) return;
      if (message.method === 'initialize' && expectsResponse(message)
        && typeof response?.result?.protocolVersion === 'string') {
        protocolVersion = response.result.protocolVersion;
      }
      if (expectsResponse(message)) {
        emit(response || rpcError(message.id, -32000, '브리지 응답이 비어 있습니다.'));
      }
    }).catch((err) => {
      if (active && !active.signal.aborted) {
        const invalidHeader = err?.code === 'ERR_INVALID_CHAR' || err?.code === 'ERR_HTTP_INVALID_HEADER_VALUE';
        emit(rpcError(message.id, -32000, invalidHeader ? INVALID_HEADER_MESSAGE : '브리지 요청을 처리하지 못했습니다.'));
      }
      logError(err);
    });
    inflight.add(task);
    task.finally(() => {
      inflight.delete(task);
      if (active && activeRequests.get(message.id) === active) activeRequests.delete(message.id);
    });
  };
  const onChunk = (chunk) => {
    let slice = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    while (slice.length > 0) {
      if (skipHeader) {
        if (!headerScan) headerScan = createHeaderScan();
        let ended = false;
        for (const { end, complete, bytes } of headerLines(slice)) {
          addHeaderLineFragment(headerScan, bytes);
          if (!complete) break;
          const finished = finishHeaderLine(headerScan);
          const pos = end + 1;
          if (finished.blank) {
            slice = slice.subarray(pos);
            if (headerScan.declaredSeen && headerScan.declaredTrusted) skipBytes = headerScan.declaredLength;
            else if (headerScan.declaredSeen) skipUntilNewline = true;
            skipHeader = false;
            headerScan = null;
            ended = true;
            break;
          }
          if (!headerScan.declaredSeen && finished.text && !isHeaderLine(finished.text)) {
            slice = slice.subarray(pos);
            skipHeader = false;
            headerScan = null;
            ended = true;
            if (!finished.truncated) {
              const lineBytes = Buffer.byteLength(finished.text);
              const jsonStart = finished.text[0] === '{' || finished.text[0] === '[';
              if (jsonStart && lineBytes <= STDIO_BODY_LIMIT) handleText(finished.text);
              else if (jsonStart) emit(rpcError(null, -32600, 'Request too large'));
              else if (lineBytes <= STDIO_HEADER_LIMIT) handleText(finished.text);
            }
            break;
          }
        }
        if (!ended) return;
        continue;
      }
      if (skipBytes > 0) {
        if (slice.length <= skipBytes) {
          skipBytes -= slice.length;
          return;
        }
        slice = slice.subarray(skipBytes);
        skipBytes = 0;
      }
      if (skipUntilNewline) {
        const nl = slice.indexOf(0x0a);
        if (nl === -1) return;
        slice = slice.subarray(nl + 1);
        skipUntilNewline = false;
      }
      if (slice.length === 0) return;
      chunks.push(slice);
      pendingBytes += slice.length;
      if (chunks.length > 1
        && (needBytes > 0 ? pendingBytes < needBytes : slice.indexOf(0x0a) === -1)
        && pendingBytes <= STDIO_BODY_LIMIT + STDIO_HEADER_LIMIT) {
        return;
      }
      const combined = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, pendingBytes);
      const taken = takeStdioMessages(combined);
      skipBytes = taken.skipBytes;
      skipUntilNewline = taken.skipUntilNewline;
      skipHeader = taken.skipHeader;
      headerScan = taken.headerScan;
      needBytes = taken.needBytes;
      if (taken.rest.length) {
        chunks = [taken.rest];
        pendingBytes = taken.rest.length;
      } else {
        chunks = [];
        pendingBytes = 0;
      }
      for (const errMsg of taken.errors) emit(rpcError(null, -32600, errMsg));
      for (const text of taken.messages) handleText(text);
      return;
    }
  };
  const enqueue = (chunk) => {
    chain = chain.then(() => onChunk(chunk)).catch(logError);
    return chain;
  };
  const drain = async () => {
    await chain;
    while (inflight.size) await Promise.all([...inflight]);
  };
  if (typeof input[Symbol.asyncIterator] === 'function' && input !== process.stdin) {
    for await (const chunk of input) await enqueue(chunk);
    await drain();
    return;
  }
  await new Promise((resolve) => {
    input.on('data', (chunk) => { enqueue(chunk); });
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      drain().then(resolve, resolve);
    };
    input.on('end', done);
    input.on('close', done);
  });
}

if (isMainModule(import.meta.url)) {
  const token = loadToken();
  if (!token) fail('공유 토큰이 비어 있거나 불완전합니다.');
  runMcpStdio({ token }).catch((err) => fail(err.message));
}
