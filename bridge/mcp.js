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

function rpcError(id, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code: -32000, message } };
}

export function takeStdioMessages(buffer) {
  const messages = [];
  let rest = buffer;
  while (rest.length) {
    if (rest[0] === 0x7b) {
      const nl = rest.indexOf(0x0a);
      if (nl === -1) break;
      const line = rest.subarray(0, nl).toString('utf8').replace(/\r$/, '').trim();
      rest = rest.subarray(nl + 1);
      if (line) messages.push(line);
      continue;
    }
    const crlf = rest.indexOf('\r\n\r\n');
    const lf = rest.indexOf('\n\n');
    const end = crlf === -1 ? lf : (lf === -1 ? crlf : Math.min(crlf, lf));
    if (end === -1) break;
    const header = rest.subarray(0, end).toString('utf8');
    const sep = crlf !== -1 && (lf === -1 || crlf <= lf) ? 4 : 2;
    const match = /content-length:\s*(\d+)/i.exec(header);
    if (!match) {
      rest = rest.subarray(end + sep);
      continue;
    }
    const length = Number(match[1]);
    const start = end + sep;
    if (rest.length < start + length) break;
    messages.push(rest.subarray(start, start + length).toString('utf8'));
    rest = rest.subarray(start + length);
  }
  return { messages, rest };
}

function postRpc(token, message) {
  const body = JSON.stringify(message);
  const host = bridgeHost();
  const port = bridgePort();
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
          resolve(rpcError(message.id, '브리지 응답을 해석하지 못했습니다.'));
        }
      });
    });
    req.on('error', () => {
      resolve(rpcError(message.id, '브리지에 연결할 수 없습니다. npm start로 브리지를 실행하세요.'));
    });
    req.end(body);
  });
}

export async function runMcpStdio({ input = process.stdin, token = loadToken(), post = (message) => postRpc(token, message) } = {}) {
  let buffer = Buffer.alloc(0);
  let chain = Promise.resolve();
  const onChunk = async (chunk) => {
    buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
    const taken = takeStdioMessages(buffer);
    buffer = taken.rest;
    for (const text of taken.messages) {
      let message;
      try {
        message = JSON.parse(text);
      } catch (_) {
        writeMessage(rpcError(null, 'Parse error'));
        continue;
      }
      const response = await post(message);
      if (response) writeMessage(response);
    }
  };
  const enqueue = (chunk) => {
    chain = chain.then(() => onChunk(chunk)).catch((err) => process.stderr.write(`${err.message}\n`));
    return chain;
  };
  if (typeof input[Symbol.asyncIterator] === 'function' && input !== process.stdin) {
    for await (const chunk of input) await enqueue(chunk);
    return;
  }
  await new Promise((resolve) => {
    input.on('data', (chunk) => { enqueue(chunk); });
    const done = () => { chain.then(resolve, resolve); };
    input.on('end', done);
    input.on('close', done);
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const token = loadToken();
  if (!token) fail('공유 토큰이 비어 있습니다.');
  runMcpStdio({ token }).catch((err) => fail(err.message));
}
