import fs from 'fs';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TOKEN_FILE = path.join(__dirname, 'secret.token');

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
  try {
    return fs.readFileSync(TOKEN_FILE, 'utf8').trim();
  } catch (err) {
    fail(`공유 토큰을 읽지 못했습니다. 브리지를 먼저 실행하거나 AGY_BRIDGE_TOKEN을 설정하세요. (${err.message})`);
  }
  return '';
}

function writeMessage(message) {
  fs.writeSync(1, `${JSON.stringify(message)}\n`);
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

function expectsResponse(message) {
  return Boolean(message)
    && typeof message === 'object'
    && !Array.isArray(message)
    && Object.prototype.hasOwnProperty.call(message, 'id');
}

function invalidRequest() {
  return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
}

function isSpace(byte) {
  return byte === 0x20 || byte === 0x09 || byte === 0x0d || byte === 0x0a;
}

function headerEnd(buffer) {
  const crlf = buffer.indexOf('\r\n\r\n');
  const lf = buffer.indexOf('\n\n');
  if (crlf === -1 && lf === -1) return null;
  if (crlf === -1 || (lf !== -1 && lf < crlf)) return { end: lf, sep: 2 };
  return { end: crlf, sep: 4 };
}

export function takeStdioMessages(buffer) {
  const messages = [];
  let rest = buffer;
  while (rest.length) {
    let start = 0;
    while (start < rest.length && isSpace(rest[start])) start += 1;
    if (start === rest.length) break;
    const head = rest[start];
    if (head === 0x7b || head === 0x5b) {
      const nl = rest.indexOf(0x0a, start);
      if (nl === -1) break;
      const line = rest.subarray(start, nl).toString('utf8').replace(/\r$/, '').trim();
      rest = rest.subarray(nl + 1);
      if (line) messages.push(line);
      continue;
    }
    const framed = rest.subarray(start);
    const sep = headerEnd(framed);
    if (!sep) {
      const nl = framed.indexOf(0x0a);
      if (nl === -1) break;
      const line = framed.subarray(0, nl).toString('utf8').replace(/\r$/, '').trim();
      if (/^[A-Za-z][A-Za-z0-9-]*\s*:/.test(line)) break;
      rest = rest.subarray(start + nl + 1);
      if (line) messages.push(line);
      continue;
    }
    const header = framed.subarray(0, sep.end).toString('utf8');
    const match = /content-length:\s*(\d+)/i.exec(header);
    if (!match) {
      rest = rest.subarray(start + sep.end + sep.sep);
      continue;
    }
    const length = Number(match[1]);
    const bodyStart = start + sep.end + sep.sep;
    if (rest.length < bodyStart + length) break;
    messages.push(rest.subarray(bodyStart, bodyStart + length).toString('utf8'));
    rest = rest.subarray(bodyStart + length);
  }
  return { messages, rest };
}

function postRpc(token, message) {
  const body = JSON.stringify(message);
  const host = bridgeHost();
  const port = bridgePort();
  const respond = expectsResponse(message);
  return new Promise((resolve) => {
    const req = http.request({
      hostname: host,
      port,
      path: '/mcp',
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
        authorization: `Bearer ${token}`,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (!text) {
          resolve(null);
          return;
        }
        try {
          resolve(JSON.parse(text));
        } catch (_) {
          resolve(respond ? rpcError(message.id, -32000, '브리지 응답을 해석하지 못했습니다.') : null);
        }
      });
    });
    req.on('error', () => {
      resolve(respond ? rpcError(message.id, -32000, '브리지에 연결할 수 없습니다. npm start로 브리지를 실행하세요.') : null);
    });
    req.end(body);
  });
}

export async function runMcpStdio({
  input = process.stdin,
  token = loadToken(),
  post = (message) => postRpc(token, message),
  write = writeMessage,
} = {}) {
  let buffer = Buffer.alloc(0);
  let chain = Promise.resolve();
  const inflight = new Set();
  const handleText = (text) => {
    let message;
    try {
      message = JSON.parse(text);
    } catch (_) {
      write(rpcError(null, -32700, 'Parse error'));
      return;
    }
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      write(invalidRequest());
      return;
    }
    const task = Promise.resolve().then(async () => {
      const response = await post(message);
      if (response && expectsResponse(message)) write(response);
    }).catch((err) => {
      process.stderr.write(`${err?.message || err}\n`);
    });
    inflight.add(task);
    task.finally(() => inflight.delete(task));
  };
  const onChunk = async (chunk) => {
    buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
    const taken = takeStdioMessages(buffer);
    buffer = taken.rest;
    for (const text of taken.messages) handleText(text);
  };
  const enqueue = (chunk) => {
    chain = chain.then(() => onChunk(chunk)).catch((err) => process.stderr.write(`${err.message}\n`));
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

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const token = loadToken();
  if (!token) fail('공유 토큰이 비어 있습니다.');
  runMcpStdio({ token }).catch((err) => fail(err.message));
}
