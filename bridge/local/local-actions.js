import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as delay } from 'node:timers/promises';
import { getSharedTokenFile } from '../core/auth.js';
import { killProcessTree, killWindowsProcessDescendants, waitForProcessGone } from '../backends/process-tree.js';
import { clampInt, clipText } from '../../extension/agent/page-tools.js';
import { localActionsFor, normalizeExecScope } from '../../extension/shared/exec-scope.js';
import { assertLocalLookupPath, createDriveTypeLookup, createPosixMountLookup, driveLetterAccess, linkPointsToRemoteShare, posixPathAccess, windowsPowerShellPath } from './remote-share.js';

const SECRET_TOKEN_FILE = path.resolve(import.meta.dirname, '..', 'secret.token');
const SECRET_FILE_ERROR = 'path is a protected bridge file';
const LIST_ENTRY_LIMIT = 200;
const LIST_CLASSIFY_CONCURRENCY = 8;
const nameCollator = new Intl.Collator();
const nativeReadDir = fs.promises.readdir;
const READ_CHARS_DEFAULT = 8000;
const READ_CHARS_MAX = 20000;
const READ_BYTES_LIMIT = 256 * 1024;
const ENCODING_SCAN_BYTES_LIMIT = 4 * 1024 * 1024;
const WRITE_BYTES_LIMIT = 1024 * 1024;
const SHELL_OUTPUT_LIMIT = 8000;
const SHELL_DECODE_BYTES = 256 * 1024;
const SHELL_TIMEOUT_DEFAULT_MS = 30000;
const SHELL_TIMEOUT_MIN_MS = 1000;
const SHELL_TIMEOUT_MAX_MS = 120000;
const DRIVE_LETTER_START = 'C'.charCodeAt(0);
const DRIVE_LETTER_COUNT = 24;
const TEXT_BOMS = [
  { encoding: 'utf-8', mark: [0xef, 0xbb, 0xbf] },
  { encoding: 'utf-16le', mark: [0xff, 0xfe] },
  { encoding: 'utf-16be', mark: [0xfe, 0xff] },
];
const NON_TEXT_CHARS = /[\u0001-\u0008\u000e-\u001f\u007f-\u009f\ufffd]/g;
const NON_TEXT_RATIO_LIMIT = 0.1;
const CP949_NOTE = '[decoded as CP949]';
const CP949_EVIDENCE = /[\u1100-\u11FF\u3040-\u31FF\u3400-\u9FFF\uA960-\uA97F\uAC00-\uD7FF\uF900-\uFAFF\uFE30-\uFE6F\uFF01-\uFF9F]/g;
const UTF8_LATIN_CHARS = /[\u00C0-\u00FF]/g;
const REPLACEMENT_CHARS = /\uFFFD/g;
const BINARY_ERROR = 'file looks binary; read_file reads text only';
const ENCODING_CACHE_LIMIT = 128;
const encodingCache = new Map();
const UTF8_STRICT_DECODER = new TextDecoder('utf-8', { fatal: true });
const UTF8_DECODER = new TextDecoder('utf-8');
const CP949_DECODER = new TextDecoder('euc-kr');

function formatBytes(bytes) {
  const gib = bytes / 1024 ** 3;
  if (gib >= 1) return `${gib.toFixed(1)} GB`;
  return `${Math.round(bytes / 1024 ** 2)} MB`;
}

function formatUptime(seconds) {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return `${days}d ${hours}h ${minutes}m`;
}

async function driveLines(lookup, signal) {
  if (process.platform !== 'win32') {
    if (lookup) {
      const access = await posixPathAccess('/', lookup.posixMountsOf);
      throwIfAborted(signal);
      if (access === 'remote') return ['  / remote share, not queried'];
      if (access !== 'local') return ['  not queried; filesystem type unknown'];
    }
    try {
      const stats = await fs.promises.statfs('/');
      return [`  / ${formatBytes(stats.bavail * stats.bsize)} free of ${formatBytes(stats.blocks * stats.bsize)}`];
    } catch {
      return ['  (none)'];
    }
  }
  const roots = Array.from({ length: DRIVE_LETTER_COUNT }, (_, index) => `${String.fromCharCode(DRIVE_LETTER_START + index)}:\\`);
  const driveTypeOf = lookup ? (lookup.driveTypeOf || createDriveTypeLookup()) : null;
  const lines = [];
  for (const root of roots) {
    throwIfAborted(signal);
    if (driveTypeOf) {
      const access = await driveLetterAccess(root[0], driveTypeOf);
      throwIfAborted(signal);
      if (access === 'remote') {
        lines.push(`  ${root} remote share, not queried`);
        continue;
      }
      if (access !== 'local') {
        lines.push(`  ${root} not queried; drive type unknown`);
        continue;
      }
    }
    try {
      const stats = await fs.promises.statfs(root);
      lines.push(`  ${root} ${formatBytes(stats.bavail * stats.bsize)} free of ${formatBytes(stats.blocks * stats.bsize)}`);
    } catch {}
  }
  return lines.length > 0 ? lines : ['  (none)'];
}

async function systemInfo(lookup, signal) {
  throwIfAborted(signal);
  const drives = await driveLines(lookup, signal);
  throwIfAborted(signal);
  const cpus = os.cpus();
  return [
    `OS: ${os.type()} ${os.release()} (${os.arch()})`,
    `CPU: ${cpus[0]?.model?.trim() || 'unknown'}, ${cpus.length} logical cores`,
    `Memory: ${formatBytes(os.freemem())} free of ${formatBytes(os.totalmem())}`,
    `Uptime: ${formatUptime(os.uptime())}`,
    'Drives:',
    ...drives,
  ].join('\n');
}

function requireAbsolute(value, field = 'path') {
  const target = String(value ?? '');
  if (!path.isAbsolute(target)) throw new Error(`${field} must be an absolute path`);
  return target;
}

function pathKey(value) {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

function comparablePath(file) {
  let value = path.resolve(file);
  if (process.platform !== 'win32') return value;
  if (/^\\\\[?.]\\unc\\/i.test(value)) value = `\\\\${value.slice(8)}`;
  else if (/^\\\\[?.]\\[a-z]:\\/i.test(value)) value = value.slice(4);
  value = value.replace(/^\\\\(?:localhost|127(?:\.\d{1,3}){3}|\[?::1\]?)\\([a-z])\$(?=\\|$)/i, '$1:');
  value = value.replace(/:[^\\]*$/, '');
  value = value.split('\\').map((component) => component.replace(/[ .]+$/, '')).join('\\');
  return pathKey(value);
}

function samePath(a, b) {
  return comparablePath(a) === comparablePath(b);
}

function statId(stats) {
  return stats.ino === 0n ? null : `${stats.dev}:${stats.ino}`;
}

async function fileId(file) {
  try {
    return statId(await fs.promises.stat(file, { bigint: true }));
  } catch {
    return null;
  }
}

async function sameFile(a, b) {
  if (samePath(a, b)) return true;
  const [left, right] = await Promise.all([fileId(a), fileId(b)]);
  if (left && right) return left === right;
  try {
    return samePath(await fs.promises.realpath(a), await fs.promises.realpath(b));
  } catch {
    return false;
  }
}

function protectedTokenFiles() {
  const shared = getSharedTokenFile();
  const defaults = [SECRET_TOKEN_FILE, `${SECRET_TOKEN_FILE}.lock`];
  return samePath(shared, SECRET_TOKEN_FILE) ? defaults : [...defaults, shared, `${shared}.lock`];
}

async function resolveWriteTarget(file, links = 0) {
  try {
    return await fs.promises.realpath(file);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  let stats;
  try {
    stats = await fs.promises.lstat(file);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const parent = path.dirname(file);
  if (parent === file) return file;
  if (stats?.isSymbolicLink()) {
    if (links >= 40) throw new Error('Too many symbolic links');
    const destination = await fs.promises.readlink(file);
    if (process.platform !== 'win32' && path.isAbsolute(destination)) {
      return resolveWriteTarget(destination, links + 1);
    }
    const realParent = await resolveWriteTarget(parent, links);
    const target = process.platform === 'win32'
      ? path.resolve(realParent, destination)
      : `${realParent}/${destination}`;
    return resolveWriteTarget(target, links + 1);
  }
  return path.join(await resolveWriteTarget(parent, links), path.basename(file));
}

async function isSecretFile(file, writing = false) {
  const protectedFiles = protectedTokenFiles();
  if (protectedFiles.some((token) => samePath(file, token))) return true;
  if ((await Promise.all(protectedFiles.map((token) => sameFile(file, token)))).some(Boolean)) return true;
  if (!writing) return false;
  const target = await resolveWriteTarget(file);
  for (const token of protectedFiles) {
    if (samePath(target, token) || samePath(target, await resolveWriteTarget(token))) return true;
  }
  return false;
}

async function isDirectoryEntry(dir, entry, lookup) {
  if (entry.isDirectory()) return true;
  if (!entry.isSymbolicLink()) return false;
  const full = path.join(dir, entry.name);
  if (lookup) {
    let remote;
    try {
      remote = await linkPointsToRemoteShare(full, lookup.driveTypeOf, lookup.posixMountsOf);
    } catch {
      return false;
    }
    if (remote !== false) return false;
  }
  try {
    return (await fs.promises.stat(full)).isDirectory();
  } catch {
    return false;
  }
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw new Error('Operation aborted by user');
}

function listedBefore(left, right) {
  return Number(right.isDirectory) - Number(left.isDirectory)
    || nameCollator.compare(left.name, right.name)
    || left.order - right.order;
}

function considerListed(top, candidate) {
  let index = 0;
  while (index < top.length && listedBefore(top[index], candidate) <= 0) index += 1;
  if (index === top.length && top.length >= LIST_ENTRY_LIMIT) return;
  top.splice(index, 0, candidate);
  if (top.length > LIST_ENTRY_LIMIT) top.pop();
}

async function* iterateDirectory(dir, signal) {
  throwIfAborted(signal);
  if (fs.promises.readdir !== nativeReadDir) {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    try {
      for (let index = 0; index < entries.length; index += 1) {
        throwIfAborted(signal);
        const entry = entries[index];
        entries[index] = undefined;
        yield entry;
      }
    } finally {
      entries.length = 0;
    }
    return;
  }
  const handle = await fs.promises.opendir(dir);
  try {
    while (true) {
      throwIfAborted(signal);
      const entry = await handle.read();
      if (!entry) break;
      yield entry;
    }
  } finally {
    await handle.close();
  }
}

async function listDir(action, signal, lookup) {
  throwIfAborted(signal);
  const dir = requireAbsolute(action.path);
  if (lookup) await assertLocalLookupPath(dir, lookup);
  throwIfAborted(signal);
  const tokenDirs = new Map();
  for (const file of protectedTokenFiles()) {
    if (samePath(dir, file)) throw new Error(SECRET_FILE_ERROR);
    const parent = path.dirname(file);
    if (!tokenDirs.has(parent)) tokenDirs.set(parent, []);
    tokenDirs.get(parent).push(pathKey(path.basename(file)));
  }
  const hiddenNames = new Set();
  await Promise.all([...tokenDirs].map(async ([parent, names]) => {
    if (await sameFile(dir, parent)) {
      for (const name of names) hiddenNames.add(name);
    }
  }));
  throwIfAborted(signal);
  const top = [];
  let count = 0;
  const pending = new Set();
  try {
    for await (const entry of iterateDirectory(dir, signal)) {
      throwIfAborted(signal);
      if (hiddenNames.has(pathKey(entry.name))) continue;
      count += 1;
      const name = entry.name;
      const order = count;
      const task = isDirectoryEntry(dir, entry, lookup).then((isDirectory) => {
        considerListed(top, { name, isDirectory, order });
      });
      const tracked = task.finally(() => pending.delete(tracked));
      pending.add(tracked);
      if (pending.size >= LIST_CLASSIFY_CONCURRENCY) {
        await Promise.race(pending);
        throwIfAborted(signal);
      }
    }
    await Promise.all(pending);
    throwIfAborted(signal);
  } finally {
    await Promise.allSettled(pending);
  }
  const shown = top.map((entry) => `${entry.name}${entry.isDirectory ? '/' : ''}`);
  const more = count > LIST_ENTRY_LIMIT ? [`... ${count - LIST_ENTRY_LIMIT} more`] : [];
  return [`${count} entries in ${dir}`, ...shown, ...more].join('\n');
}

function bomEncoding(bytes) {
  return TEXT_BOMS.find(({ mark }) => mark.every((byte, index) => bytes[index] === byte));
}

function looksBinary(text) {
  const nonTextCount = text.match(NON_TEXT_CHARS)?.length ?? 0;
  return nonTextCount / text.length > NON_TEXT_RATIO_LIMIT;
}

function parseCursor(rawCursor) {
  if (rawCursor == null || rawCursor === '') return 0;
  if (typeof rawCursor === 'number') {
    if (!Number.isSafeInteger(rawCursor) || rawCursor < 0) {
      throw new Error('cursor must be a non-negative integer');
    }
    return rawCursor;
  }
  if (typeof rawCursor === 'string' && /^\d+$/.test(rawCursor)) {
    const cursor = Number(rawCursor);
    if (Number.isSafeInteger(cursor)) return cursor;
  }
  throw new Error('cursor must be a non-negative integer');
}

function isCleanText(nonTextCount, textLength) {
  return textLength === 0 || nonTextCount / textLength <= NON_TEXT_RATIO_LIMIT;
}

function cacheFileEncoding(key, value) {
  encodingCache.delete(key);
  encodingCache.set(key, value);
  while (encodingCache.size > ENCODING_CACHE_LIMIT) {
    encodingCache.delete(encodingCache.keys().next().value);
  }
}

async function forEachFileChunk(handle, headBytes, scanEnd, signal, onChunk, shouldContinue = () => true) {
  throwIfAborted(signal);
  onChunk(headBytes);
  let offset = headBytes.length;
  if (offset >= scanEnd || !shouldContinue()) return;
  const buffer = Buffer.alloc(Math.min(scanEnd - offset, READ_BYTES_LIMIT));
  while (offset < scanEnd && shouldContinue()) {
    const readLength = Math.min(scanEnd - offset, buffer.length);
    const { bytesRead } = await handle.read(buffer, 0, readLength, offset);
    throwIfAborted(signal);
    if (bytesRead === 0) break;
    onChunk(buffer.subarray(0, bytesRead));
    offset += bytesRead;
  }
}

async function scanFileEncoding(handle, headBytes, fileSize, signal) {
  throwIfAborted(signal);
  const scanEnd = Math.min(fileSize, ENCODING_SCAN_BYTES_LIMIT);
  const bom = bomEncoding(headBytes);
  if (bom) {
    return { encoding: bom.encoding, bomLength: bom.mark.length };
  }
  if (headBytes.includes(0)) throw new Error(BINARY_ERROR);
  const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
  let utf8Valid = true;
  let validTextLength = 0;
  let validNonTextCount = 0;
  const accountValidText = (text) => {
    validTextLength += text.length;
    validNonTextCount += (text.match(NON_TEXT_CHARS)?.length ?? 0) - (text.match(REPLACEMENT_CHARS)?.length ?? 0);
  };
  await forEachFileChunk(
    handle,
    headBytes,
    scanEnd,
    signal,
    (bytes) => {
      if (bytes.includes(0)) throw new Error(BINARY_ERROR);
      try {
        accountValidText(utf8Decoder.decode(bytes, { stream: true }));
      } catch {
        utf8Valid = false;
      }
    },
    () => utf8Valid,
  );
  throwIfAborted(signal);
  if (utf8Valid && scanEnd === fileSize) {
    try {
      accountValidText(utf8Decoder.decode());
    } catch {
      utf8Valid = false;
    }
  }
  if (utf8Valid) {
    if (!isCleanText(validNonTextCount, validTextLength)) throw new Error(BINARY_ERROR);
    return { encoding: 'utf-8', bomLength: 0, alignUtf8: scanEnd === fileSize };
  }
  const headCp949 = new TextDecoder('euc-kr').decode(headBytes);
  const headUtf8 = new TextDecoder('utf-8').decode(headBytes);
  const headUtf8NonTextCount = headUtf8.match(NON_TEXT_CHARS)?.length ?? 0;
  const singleUtf8Replacement = headUtf8.length >= 6 && headUtf8NonTextCount === 1 && headUtf8.includes('\uFFFD');
  if (
    !singleUtf8Replacement &&
    !isCleanText(headCp949.match(NON_TEXT_CHARS)?.length ?? 0, headCp949.length) &&
    !isCleanText(headUtf8NonTextCount, headUtf8.length)
  ) {
    throw new Error(BINARY_ERROR);
  }
  const utf8LossyDecoder = new TextDecoder('utf-8');
  const cp949Decoder = new TextDecoder('euc-kr');
  let cp949TextLength = 0;
  let cp949NonTextCount = 0;
  let cp949ReplacementCount = 0;
  let utf8TextLength = 0;
  let utf8NonTextCount = 0;
  let utf8ReplacementCount = 0;
  let utf8LatinCount = 0;
  let cp949EvidenceCount = 0;
  const account = (cp949Text, utf8Text) => {
    cp949TextLength += cp949Text.length;
    cp949NonTextCount += cp949Text.match(NON_TEXT_CHARS)?.length ?? 0;
    cp949ReplacementCount += cp949Text.match(REPLACEMENT_CHARS)?.length ?? 0;
    cp949EvidenceCount += cp949Text.match(CP949_EVIDENCE)?.length ?? 0;
    utf8TextLength += utf8Text.length;
    utf8NonTextCount += utf8Text.match(NON_TEXT_CHARS)?.length ?? 0;
    utf8ReplacementCount += utf8Text.match(REPLACEMENT_CHARS)?.length ?? 0;
    utf8LatinCount += utf8Text.match(UTF8_LATIN_CHARS)?.length ?? 0;
  };
  await forEachFileChunk(handle, headBytes, scanEnd, signal, (bytes) => {
    if (bytes.includes(0)) throw new Error(BINARY_ERROR);
    account(
      cp949Decoder.decode(bytes, { stream: true }),
      utf8LossyDecoder.decode(bytes, { stream: true }),
    );
  });
  throwIfAborted(signal);
  if (scanEnd === fileSize) account(cp949Decoder.decode(), utf8LossyDecoder.decode());
  const cp949Clean = isCleanText(cp949NonTextCount, cp949TextLength);
  const utf8Clean = isCleanText(utf8NonTextCount, utf8TextLength);
  if (!cp949Clean && !utf8Clean && !(singleUtf8Replacement && utf8ReplacementCount === 1)) throw new Error(BINARY_ERROR);
  const cp949LooksPlausible = cp949Clean && (cp949EvidenceCount > 0 || cp949ReplacementCount === 0);
  const utf8LooksWorse = !utf8Clean || cp949ReplacementCount < utf8ReplacementCount;
  const notLatinText = utf8LatinCount === 0 || cp949EvidenceCount > utf8LatinCount;
  if (cp949LooksPlausible && utf8LooksWorse && notLatinText) {
    return { encoding: 'euc-kr', bomLength: 0, note: CP949_NOTE };
  }
  return { encoding: 'utf-8', bomLength: 0 };
}

async function detectFileEncoding(file, handle, headBytes, stats, signal) {
  const key = JSON.stringify([path.resolve(file), stats.size, stats.mtimeMs, stats.ctimeMs, stats.dev, stats.ino]);
  const cached = encodingCache.get(key);
  if (cached) {
    encodingCache.delete(key);
    encodingCache.set(key, cached);
    if (cached.binary) throw new Error(BINARY_ERROR);
    return cached;
  }
  let detected;
  try {
    detected = await scanFileEncoding(handle, headBytes, stats.size, signal);
  } catch (err) {
    if (err?.message === BINARY_ERROR) cacheFileEncoding(key, { binary: true });
    throw err;
  }
  cacheFileEncoding(key, detected);
  return detected;
}

function bytesConsumedFor(chunk, body, text, encoding, isEof) {
  if (!body) return 0;
  if (isEof && body === text) {
    return chunk.length;
  }
  if (encoding === 'utf-16le' || encoding === 'utf-16be') {
    return body.length * 2;
  }
  let low = 0;
  let high = chunk.length;
  let ans = chunk.length;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const decoded = decodeChunk(chunk.subarray(0, mid), encoding, true);
    if (decoded.length >= body.length) {
      ans = mid;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  if (body.endsWith('\uFFFD') && ans > 0 &&
      decodeChunk(chunk.subarray(0, ans), encoding, false) !== body &&
      decodeChunk(chunk.subarray(0, ans - 1), encoding, false) === body) {
    return ans - 1;
  }
  return ans;
}

function alignChunkStart(chunk, startOffset, { encoding, bomLength, alignUtf8 }) {
  if (chunk.length === 0) return { chunk, startOffset };
  if (alignUtf8) {
    let skip = 0;
    while (skip < chunk.length && (chunk[skip] & 0xc0) === 0x80) {
      skip++;
    }
    if (skip > 0) {
      return { chunk: chunk.subarray(skip), startOffset: startOffset + skip };
    }
    return { chunk, startOffset };
  }
  if (encoding === 'utf-16le' || encoding === 'utf-16be') {
    let skip = 0;
    const rel = (startOffset - bomLength) % 2;
    if (rel !== 0) {
      skip += 1;
    }
    const alignedChunk = chunk.subarray(skip);
    if (alignedChunk.length >= 2) {
      const unit = encoding === 'utf-16le' ? alignedChunk.readUInt16LE(0) : alignedChunk.readUInt16BE(0);
      if (unit >= 0xd800 && unit <= 0xdfff) {
        if (unit >= 0xdc00) {
          skip += 2;
        }
      }
    }
    if (skip > 0) {
      return { chunk: chunk.subarray(skip), startOffset: startOffset + skip };
    }
    return { chunk, startOffset };
  }
  return { chunk, startOffset };
}

function decodeChunk(chunk, encoding, stream) {
  if (chunk.length === 0) return '';
  if (encoding === 'utf-16le' || encoding === 'utf-16be') {
    const evenLength = chunk.length - (chunk.length % 2);
    return new TextDecoder(encoding, { ignoreBOM: true }).decode(chunk.subarray(0, evenLength), { stream });
  }
  return new TextDecoder(encoding, { ignoreBOM: true }).decode(chunk, { stream });
}

async function readFile(action, signal, lookup) {
  throwIfAborted(signal);
  const file = requireAbsolute(action.path);
  if (lookup) await assertLocalLookupPath(file, lookup);
  throwIfAborted(signal);
  if (await isSecretFile(file)) throw new Error(SECRET_FILE_ERROR);
  throwIfAborted(signal);
  const limit = clampInt(action.maxLength, 1, READ_CHARS_MAX, READ_CHARS_DEFAULT);
  const cursor = parseCursor(action.cursor);
  const empty = action.structuredRead ? { body: '(empty file)', suffix: '', continued: false, truncated: false } : '(empty file)';
  const stats = await fs.promises.stat(file);
  throwIfAborted(signal);
  if (!stats.isFile()) throw new Error('path is not a file');
  if (cursor > stats.size) throw new Error('cursor exceeds file size');
  if (cursor === stats.size || stats.size === 0) return empty;
  const handle = await fs.promises.open(file, 'r');
  let text;
  let encoding;
  let bomLength = 0;
  let note;
  let startOffset = cursor;
  let rawChunk;
  let isEof = false;
  try {
    throwIfAborted(signal);
    const headLength = Math.min(stats.size, READ_BYTES_LIMIT);
    const headBuffer = Buffer.alloc(headLength);
    const { bytesRead: headRead } = await handle.read(headBuffer, 0, headLength, 0);
    throwIfAborted(signal);
    const headBytes = headBuffer.subarray(0, headRead);
    const detected = await detectFileEncoding(file, handle, headBytes, stats, signal);
    throwIfAborted(signal);
    encoding = detected.encoding;
    bomLength = detected.bomLength;
    note = detected.note;
    if (cursor < bomLength) {
      startOffset = bomLength;
    }
    if (startOffset >= stats.size) {
      return empty;
    }
    if (startOffset === 0 && bomLength === 0) {
      rawChunk = headBytes;
    } else if (startOffset === bomLength && stats.size <= READ_BYTES_LIMIT) {
      rawChunk = headBytes.subarray(bomLength);
    } else if (startOffset < headBytes.length && stats.size <= READ_BYTES_LIMIT) {
      rawChunk = headBytes.subarray(startOffset);
    } else {
      const readLength = Math.min(stats.size - startOffset, READ_BYTES_LIMIT);
      const chunkBuffer = Buffer.alloc(readLength);
      const { bytesRead: chunkRead } = await handle.read(chunkBuffer, 0, readLength, startOffset);
      throwIfAborted(signal);
      rawChunk = chunkBuffer.subarray(0, chunkRead);
    }
    const aligned = alignChunkStart(rawChunk, startOffset, detected);
    startOffset = aligned.startOffset;
    rawChunk = aligned.chunk;
    isEof = startOffset + rawChunk.length >= stats.size;
    text = decodeChunk(rawChunk, encoding, !isEof);
  } finally {
    await handle.close();
  }
  throwIfAborted(signal);
  let body = clipText(text, limit);
  if (!body && text.length > 0) {
    const firstCodePointLength = (text.codePointAt(0) > 0xFFFF) ? 2 : 1;
    body = text.slice(0, firstCodePointLength);
  }
  if (!body) return empty;
  const bytesConsumed = bytesConsumedFor(rawChunk, body, text, encoding, isEof);
  const nextCursor = startOffset + bytesConsumed;
  const isTruncated = nextCursor < stats.size;
  const lines = [];
  if (isTruncated) lines.push(`[truncated: ${stats.size} bytes total, next cursor ${nextCursor}]`);
  if (note) lines.push(note);
  const suffix = lines.length ? `\n${lines.join('\n')}` : '';
  return action.structuredRead
    ? { body, suffix, continued: startOffset > bomLength, truncated: isTruncated }
    : body + suffix;
}

async function writeFile(action, signal) {
  throwIfAborted(signal);
  const file = requireAbsolute(action.path);
  if (await isSecretFile(file, true)) throw new Error(SECRET_FILE_ERROR);
  throwIfAborted(signal);
  const content = String(action.content ?? '');
  const size = Buffer.byteLength(content, 'utf8');
  if (size > WRITE_BYTES_LIMIT) throw new Error(`content is ${size} bytes, the limit is ${WRITE_BYTES_LIMIT}`);
  const dir = path.dirname(file);
  if (dir !== path.parse(file).root) await fs.promises.mkdir(dir, { recursive: true });
  const { O_WRONLY, O_CREAT, O_EXCL, O_NONBLOCK = 0, O_NOFOLLOW = 0 } = fs.constants;
  const target = O_NOFOLLOW ? file : await resolveWriteTarget(file);
  const flags = O_WRONLY | O_NONBLOCK | O_NOFOLLOW;
  throwIfAborted(signal);
  let handle;
  try {
    handle = await fs.promises.open(target, flags);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    if (await isSecretFile(target, true)) throw new Error(SECRET_FILE_ERROR);
    throwIfAborted(signal);
    handle = await fs.promises.open(target, flags | O_CREAT | O_EXCL);
  }
  try {
    const stats = await handle.stat({ bigint: true });
    if (!stats.isFile()) throw new Error('path is not a file');
    const id = statId(stats);
    const protectedIds = await Promise.all(protectedTokenFiles().map(fileId));
    if ((id !== null && protectedIds.includes(id)) || await isSecretFile(target, true)) {
      throw new Error(SECRET_FILE_ERROR);
    }
    throwIfAborted(signal);
    await handle.truncate(0);
    await handle.writeFile(content, 'utf8');
  } finally {
    await handle.close();
  }
  return `wrote ${size} bytes to ${file}`;
}

function windowsShellScript(command) {
  return [
    command,
    '',
    '$ok = $?',
    '$code = $LASTEXITCODE',
    'if ($null -ne $code -and $code -ne 0) { exit $code }',
    'if (-not $ok) { exit 1 }',
    'exit 0',
  ].join('\n');
}

async function shellInvocation(command) {
  if (process.platform === 'win32') {
    const scriptPath = path.join(os.tmpdir(), `local-shell-${crypto.randomUUID()}.ps1`);
    const cleanup = () => fs.promises.unlink(scriptPath).catch(() => {});
    const script = await fs.promises.open(scriptPath, 'wx', 0o600);
    try {
      try {
        await script.writeFile(`\ufeff${windowsShellScript(command)}`, 'utf8');
      } finally {
        await script.close();
      }
    } catch (err) {
      await cleanup();
      throw err;
    }
    return {
      file: windowsPowerShellPath(),
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        [
          '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
          '$global:LASTEXITCODE = $null',
          `& '${scriptPath.replace(/'/g, "''")}'`,
          '$ok = $?',
          'if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }',
          'if (-not $ok) { exit 1 }',
          'exit 0',
        ].join('\n'),
      ],
      cleanup,
    };
  }
  return { file: '/bin/sh', args: ['-c', command], cleanup: () => Promise.resolve() };
}


function confirmNoLiveGroupMembers(pgid) {
  return new Promise((resolve) => {
    execFile('ps', ['-A', '-o', 'pgid=', '-o', 'state='], { timeout: 1000 }, (err, stdout) => {
      if (err) return resolve(false);
      const hasLiveMember = stdout.trim().split('\n').some((row) => {
        const [group, state] = row.trim().split(/\s+/);
        return Number(group) === pgid && !state?.startsWith('Z');
      });
      resolve(!hasLiveMember);
    });
  });
}

async function killShell(child, spawnedAt) {
  const rootPid = child.pid;
  if (rootPid === undefined) return true;
  if (!Number.isInteger(rootPid) || rootPid <= 0) return false;
  if (process.platform !== 'win32') {
    try {
      process.kill(-rootPid, 'SIGKILL');
    } catch (err) {
      return err?.code === 'ESRCH';
    }
    const deadline = performance.now() + 1500;
    while (true) {
      try {
        process.kill(-rootPid, 0);
      } catch (err) {
        return err?.code === 'ESRCH';
      }
      if (performance.now() >= deadline) return confirmNoLiveGroupMembers(rootPid);
      await delay(25);
    }
  }
  const parentExited = child.exitCode != null || child.signalCode != null;
  const parentConfirmed = parentExited ? true : await killProcessTree(child) === true;
  if (!await killWindowsProcessDescendants(rootPid, spawnedAt)) return false;
  if (!parentExited && !parentConfirmed) return waitForProcessGone(rootPid);
  return true;
}

function utf8SequenceLength(lead) {
  if (lead >= 0xc2 && lead <= 0xdf) return 2;
  if (lead >= 0xe0 && lead <= 0xef) return 3;
  if (lead >= 0xf0 && lead <= 0xf4) return 4;
  return 0;
}

function tryDecodeStrictUtf8(bytes) {
  try {
    return UTF8_STRICT_DECODER.decode(bytes);
  } catch {
    return null;
  }
}

function decodeUtf8(bytes) {
  return UTF8_DECODER.decode(bytes);
}

function incompleteUtf8TailLength(bytes) {
  const max = Math.min(3, bytes.length);
  for (let size = 1; size <= max; size++) {
    const start = bytes.length - size;
    const expected = utf8SequenceLength(bytes[start]);
    if (expected <= size) continue;
    let continuations = true;
    for (let index = 1; index < size; index++) {
      if ((bytes[start + index] & 0xc0) !== 0x80) continuations = false;
    }
    if (continuations && tryDecodeStrictUtf8(bytes.subarray(0, start)) !== null) return size;
  }
  return 0;
}

function decodeShellLine(bytes) {
  const utf8 = tryDecodeStrictUtf8(bytes);
  if (utf8 !== null) return { text: utf8, cp949: false };
  if (bytes.includes(0)) return { text: decodeUtf8(bytes), cp949: false };
  const text = CP949_DECODER.decode(bytes);
  if (!text || looksBinary(text)) return { text: decodeUtf8(bytes), cp949: false };
  return { text, cp949: true };
}

function decodeShellByLine(bytes) {
  const parts = [];
  let cp949 = false;
  let start = 0;
  for (let index = 0; index <= bytes.length; index++) {
    if (index < bytes.length && bytes[index] !== 0x0a) continue;
    const line = decodeShellLine(bytes.subarray(start, index));
    if (line.cp949) cp949 = true;
    parts.push(line.text);
    if (index < bytes.length) parts.push('\n');
    start = index + 1;
  }
  return { text: parts.join(''), cp949 };
}

function decodeShellBytes(bytes, cut) {
  if (bytes.length === 0) return { text: '', cp949: false };
  if (cut) {
    const tail = incompleteUtf8TailLength(bytes);
    if (tail > 0) {
      return { text: `${decodeUtf8(bytes.subarray(0, bytes.length - tail))}\uFFFD`, cp949: false };
    }
  }
  const utf8 = tryDecodeStrictUtf8(bytes);
  if (utf8 !== null) return { text: utf8, cp949: false };
  return decodeShellByLine(bytes);
}

function createShellCapture() {
  const chunks = [];
  let stored = 0;
  let overflow = 0;
  const utf8 = new StringDecoder('utf8');
  let utf8Text = '';
  let utf8Length = 0;
  return {
    push(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const text = utf8.write(buf);
      utf8Length += text.length;
      utf8Text = appendCapped(utf8Text, text);
      if (stored >= SHELL_DECODE_BYTES) {
        overflow += buf.length;
        return;
      }
      const room = SHELL_DECODE_BYTES - stored;
      if (buf.length <= room) {
        chunks.push(buf);
        stored += buf.length;
        return;
      }
      chunks.push(buf.subarray(0, room));
      stored += room;
      overflow += buf.length - room;
    },
    finish(cut) {
      const tail = utf8.end();
      utf8Length += tail.length;
      utf8Text = appendCapped(utf8Text, tail);
      const bytes = stored === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, stored);
      const decoded = decodeShellBytes(bytes, cut || overflow > 0);
      if (!decoded.cp949) return { text: utf8Text, length: utf8Length, cp949: false };
      return {
        text: clipText(decoded.text, SHELL_OUTPUT_LIMIT),
        length: decoded.text.length + overflow,
        cp949: true,
      };
    },
  };
}

function appendCapped(current, text) {
  if (current.length >= SHELL_OUTPUT_LIMIT) return current;
  return clipText(current + text, SHELL_OUTPUT_LIMIT);
}

function withTruncation(raw, totalLength) {
  const text = raw.trimEnd();
  return totalLength > raw.length ? `${text}\n[truncated: showing ${raw.length} of ${totalLength} chars]` : text;
}

function withDecodeNote(body, cp949) {
  return cp949 ? `${body}\n${CP949_NOTE}` : body;
}

function shellOutputLines({ stdout, stderr, stdoutLength, stderrLength, stdoutCp949, stderrCp949 }) {
  const lines = [];
  if (stdoutLength > stdout.length || stderrLength > stderr.length) {
    lines.push(`output lengths: stdout ${stdoutLength} chars, stderr ${stderrLength} chars`);
  }
  if (stdout.trim()) lines.push(`stdout:\n${withDecodeNote(withTruncation(stdout, stdoutLength), stdoutCp949)}`);
  if (stderr.trim()) lines.push(`stderr:\n${withDecodeNote(withTruncation(stderr, stderrLength), stderrCp949)}`);
  return lines;
}

function formatShellResult({ code, stdout, stderr, stdoutLength, stderrLength, stdoutCp949, stderrCp949, timedOut, timeoutMs }) {
  const lines = [timedOut ? `timed out after ${timeoutMs} ms` : `exit code ${code}`];
  lines.push(...shellOutputLines({ stdout, stderr, stdoutLength, stderrLength, stdoutCp949, stderrCp949 }));
  if (!stdout.trim() && !stderr.trim()) lines.push('(no output)');
  return lines.join('\n');
}

async function runShell(action, signal) {
  if (signal?.aborted) throw new Error('Operation aborted by user');
  const command = String(action.command ?? '').trim();
  const cwd = action.cwd ? requireAbsolute(action.cwd, 'cwd') : undefined;
  if (cwd) {
    let stats;
    try {
      stats = await fs.promises.stat(cwd);
    } catch (err) {
      if (err.code === 'ENOENT') throw new Error(`cwd not found: ${cwd}`);
      if (err.code === 'ENOTDIR') throw new Error(`cwd is not a directory: ${cwd}`);
      throw err;
    }
    if (!stats.isDirectory()) throw new Error(`cwd is not a directory: ${cwd}`);
    if (signal?.aborted) throw new Error('Operation aborted by user');
  }
  const timeoutMs = clampInt(action.timeoutMs, SHELL_TIMEOUT_MIN_MS, SHELL_TIMEOUT_MAX_MS, SHELL_TIMEOUT_DEFAULT_MS);
  const { file, args, cleanup } = await shellInvocation(command);
  try {
    if (signal?.aborted) throw new Error('Operation aborted by user');
    return await new Promise((resolve, reject) => {
      const spawnedAt = Date.now();
      const child = spawn(file, args, {
        cwd,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const stdoutCapture = createShellCapture();
      const stderrCapture = createShellCapture();
      let stdout = '';
      let stderr = '';
      let stdoutLength = 0;
      let stderrLength = 0;
      let stdoutCp949 = false;
      let stderrCp949 = false;
      let timedOut = false;
      let settled = false;
      let stopping = false;
      const finish = (settle, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        settle(value);
      };
      const closePipes = () => {
        child.stdout.destroy();
        child.stderr.destroy();
      };
      const kill = () => killShell(child, spawnedAt).finally(closePipes);
      const takeCaptures = (cut) => {
        const out = stdoutCapture.finish(cut);
        const err = stderrCapture.finish(cut);
        stdout = out.text;
        stderr = err.text;
        stdoutLength = out.length;
        stderrLength = err.length;
        stdoutCp949 = out.cp949;
        stderrCp949 = err.cp949;
      };
      const cleanupFailure = (cause) => Object.assign(new Error([
        'shell cleanup was not confirmed',
        ...shellOutputLines({ stdout, stderr, stdoutLength, stderrLength, stdoutCp949, stderrCp949 }),
      ].join('\n'), { cause }), { code: 'localCleanupFailed' });
      const failCleanup = (err) => {
        takeCaptures(true);
        finish(reject, cleanupFailure(err));
      };
      let timer;
      const abort = () => {
        if (settled || stopping) return;
        stopping = true;
        clearTimeout(timer);
        void kill().then((confirmed) => {
          takeCaptures(true);
          finish(reject, confirmed ? new Error('Operation aborted by user') : cleanupFailure());
        }, failCleanup);
      };
      timer = setTimeout(() => {
        if (signal?.aborted) {
          abort();
          return;
        }
        if (settled || stopping) return;
        stopping = true;
        timedOut = true;
        void kill().then((confirmed) => {
          takeCaptures(true);
          if (!confirmed) {
            finish(reject, cleanupFailure());
            return;
          }
          if (signal?.aborted) {
            finish(reject, new Error('Operation aborted by user'));
            return;
          }
          finish(resolve, formatShellResult({ code: null, stdout, stderr, stdoutLength, stderrLength, stdoutCp949, stderrCp949, timedOut, timeoutMs }));
        }, failCleanup);
      }, timeoutMs);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
      child.stdout.on('data', (chunk) => stdoutCapture.push(chunk));
      child.stderr.on('data', (chunk) => stderrCapture.push(chunk));
      child.on('error', (err) => {
        if (settled || stopping) return;
        finish(reject, err);
      });
      child.on('close', (code) => {
        if (settled || stopping) return;
        takeCaptures(false);
        if (signal?.aborted) {
          finish(reject, new Error('Operation aborted by user'));
          return;
        }
        finish(resolve, formatShellResult({ code, stdout, stderr, stdoutLength, stderrLength, stdoutCp949, stderrCp949, timedOut, timeoutMs }));
      });
    });
  } finally {
    await cleanup();
  }
}

const HANDLERS = {
  system_info: (_action, signal, lookup) => systemInfo(lookup, signal),
  list_dir: (action, signal, lookup) => listDir(action, signal, lookup),
  read_file: (action, signal, lookup) => readFile(action, signal, lookup),
  write_file: (action, signal) => writeFile(action, signal),
  shell: (action, signal) => runShell(action, signal),
};

export async function runLocalAction(action, { scope, signal, driveTypeOf, posixMountsOf } = {}) {
  const name = String(action?.action || '').toLowerCase().trim();
  if (!localActionsFor(scope).includes(name) || !Object.hasOwn(HANDLERS, name)) {
    throw new Error(`Action "${name}" is not allowed in the "${scope}" scope`);
  }
  const lookup = normalizeExecScope(scope) === 'local-read'
    ? {
        driveTypeOf: driveTypeOf || createDriveTypeLookup(),
        posixMountsOf: posixMountsOf || createPosixMountLookup(),
      }
    : null;
  return await HANDLERS[name](action, signal, lookup);
}
