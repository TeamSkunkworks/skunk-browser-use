import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileIdentityFromStats, foldPath, warnDevLogWrite } from './dev-log-files.js';
import { entryContainsRawBody, lineContainsRawBody } from './dev-log-support-schema.js';

const SUPPORT_WRITE_QUEUE_LIMIT = 1024;
const SUPPORT_WRITE_QUEUE_MAX_BYTES = 4 * 1024 * 1024;
const SUPPORT_FILE_CHECKS_LIMIT = 128;

const supportFileChecks = new Map();
const supportSeparationWarnedPaths = new Set();

const supportWriteQueue = [];
let supportWriteActive = null;
let supportWriteBytes = 0;
let supportWriteDroppedLines = 0;
let supportWriteByteLimitDrops = 0;

export function resetSupportWrites() {
  supportFileChecks.clear();
  supportSeparationWarnedPaths.clear();
  for (const job of supportWriteQueue) {
    supportWriteBytes -= job.bytes;
    job.finish?.();
  }
  supportWriteQueue.length = 0;
  supportWriteDroppedLines = 0;
  supportWriteByteLimitDrops = 0;
}

export function flushSupportWrites() {
  return supportWriteActive;
}

export function defaultSupportSibling(supportPath) {
  return supportPath.toLowerCase().endsWith('.jsonl')
    ? `${supportPath.slice(0, -'.jsonl'.length)}.support.jsonl`
    : `${supportPath}.support.jsonl`;
}

function sameSupportFileState(before, after) {
  return before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

function checkedSupportFormat(stats) {
  if (stats.size === 0n) return 'support';
  const check = supportFileChecks.get(fileIdentityFromStats(stats));
  if (check && sameSupportFileState(check, stats)) return check.format;
  return undefined;
}

function rememberSupportFormat(stats, format) {
  const identity = fileIdentityFromStats(stats);
  if (!identity) return;
  supportFileChecks.delete(identity);
  if (supportFileChecks.size >= SUPPORT_FILE_CHECKS_LIMIT) {
    supportFileChecks.delete(supportFileChecks.keys().next().value);
  }
  const { size, mtimeNs, ctimeNs } = stats;
  supportFileChecks.set(identity, { size, mtimeNs, ctimeNs, format });
}

function fileContainsRawBody(filePath) {
  try {
    const stats = fs.statSync(filePath, { bigint: true });
    if (!stats.isFile()) return false;
    const checked = checkedSupportFormat(stats);
    if (checked) return checked === 'raw';
    return fs.readFileSync(filePath, 'utf8').split('\n').some(lineContainsRawBody);
  } catch {
    return false;
  }
}

function warnSupportSeparation(supportPath, effective) {
  const key = foldPath(supportPath);
  if (supportSeparationWarnedPaths.has(key)) return;
  supportSeparationWarnedPaths.add(key);
  console.warn(effective
    ? `[Bridge][dev] Support log path ${supportPath} already contains raw-format entries. Writing support entries to ${effective} instead and leaving the existing file unchanged.`
    : `[Bridge][dev] Support log path ${supportPath} already contains raw-format entries. Skipping support log writes and leaving the existing file unchanged.`);
}

function findCleanSupportLogPath(supportPath) {
  let candidate = supportPath;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (!fileContainsRawBody(candidate) && !fileContainsRawBody(`${candidate}.1`)) return candidate;
    if (attempt < 3) candidate = defaultSupportSibling(candidate);
  }
  return '';
}

export function resolveSupportLogPath(supportPath, { warn = true } = {}) {
  if (!supportPath) return '';
  const effective = findCleanSupportLogPath(supportPath);
  if (warn && effective !== supportPath) warnSupportSeparation(supportPath, effective);
  return effective;
}

async function supportStats(filePath) {
  try {
    return await fs.promises.stat(filePath, { bigint: true });
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
    return null;
  }
}

function sameSupportFileVersion(before, after) {
  return before.dev === after.dev && before.ino === after.ino && sameSupportFileState(before, after);
}

async function scanSupportFormat(file) {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const decoder = new StringDecoder('utf8');
  let tail = '';
  while (true) {
    const { bytesRead, buffer: data } = await file.read(buffer);
    if (bytesRead === 0) break;
    const chunk = decoder.write(data.subarray(0, bytesRead));
    let start = 0;
    let end = chunk.indexOf('\n');
    if (end < 0) {
      tail += chunk;
      continue;
    }
    if (lineContainsRawBody(tail + chunk.slice(0, end))) return 'raw';
    while (end >= 0) {
      start = end + 1;
      end = chunk.indexOf('\n', start);
      if (end >= 0 && lineContainsRawBody(chunk.slice(start, end))) return 'raw';
    }
    tail = chunk.slice(start);
  }
  tail += decoder.end();
  if (!tail) return 'support';
  return lineContainsRawBody(tail) ? 'raw' : 'unterminated';
}

async function fileContainsRawBodyAsync(filePath, stats) {
  if (!stats?.isFile()) return false;
  const checked = checkedSupportFormat(stats);
  if (checked) return checked === 'raw';
  let file;
  try {
    file = await fs.promises.open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    const opened = await file.stat({ bigint: true });
    if (!opened.isFile() || !sameSupportFileVersion(stats, opened)) return true;
    const format = await scanSupportFormat(file);
    if (!sameSupportFileVersion(opened, await file.stat({ bigint: true }))) return true;
    rememberSupportFormat(opened, format);
    return format === 'raw';
  } catch {
    return false;
  } finally {
    await file?.close();
  }
}

export async function resolveQueuedSupportLogPath(supportPath) {
  let candidate = supportPath;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const rotatedPath = `${candidate}.1`;
    const [active, rotated] = await Promise.all([supportStats(candidate), supportStats(rotatedPath)]);
    if (!await fileContainsRawBodyAsync(candidate, active) && !await fileContainsRawBodyAsync(rotatedPath, rotated)) {
      if (candidate !== supportPath) warnSupportSeparation(supportPath, candidate);
      return { destination: candidate, stats: active };
    }
    candidate = defaultSupportSibling(candidate);
  }
  warnSupportSeparation(supportPath, '');
  return null;
}

async function rotateSupportLog(destination, stats) {
  const rotated = `${destination}.1`;
  await fs.promises.rename(destination, rotated);
  const format = checkedSupportFormat(stats);
  if (!format) return;
  const moved = await supportStats(rotated).catch(() => null);
  const identity = fileIdentityFromStats(stats);
  if (moved?.isFile() && identity && identity === fileIdentityFromStats(moved)
    && moved.size === stats.size && moved.mtimeNs === stats.mtimeNs) {
    rememberSupportFormat(moved, format);
  }
}

async function appendSupportLine(destination, stats, serialized, bytes, containsRaw) {
  const file = await fs.promises.open(destination, 'a', 0o644);
  let before;
  let clean;
  let writtenBytes = bytes;
  try {
    before = await file.stat({ bigint: true });
    if (!before.isFile() || (before.size > 0n && (!stats || !sameSupportFileVersion(stats, before)))) {
      throw new Error('support log changed before append');
    }
    const format = checkedSupportFormat(before);
    const needsNewline = format === 'unterminated';
    writtenBytes = needsNewline ? bytes + 1 : bytes;
    clean = !containsRaw && before.ino !== 0n && (format === 'support' || needsNewline);
    await file.appendFile(needsNewline ? `\n${serialized}` : serialized);
  } finally {
    await file.close();
  }
  if (clean) {
    const after = await supportStats(destination).catch(() => null);
    if (after?.dev === before.dev && after.ino === before.ino && after.size === before.size + BigInt(writtenBytes)) {
      rememberSupportFormat(after, 'support');
    }
  }
}

function knownSupportFormat(filePath) {
  try {
    const stats = fs.statSync(filePath, { bigint: true });
    return stats.isFile() ? checkedSupportFormat(stats) : 'support';
  } catch (err) {
    return err?.code === 'ENOENT' ? 'support' : undefined;
  }
}

export function knownSupportDestination(supportPath) {
  let candidate = supportPath;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const current = knownSupportFormat(candidate);
    if (current === undefined) return undefined;
    if (current !== 'raw') {
      const rotated = knownSupportFormat(`${candidate}.1`);
      if (rotated === undefined) return undefined;
      if (rotated !== 'raw') return candidate;
    }
    candidate = defaultSupportSibling(candidate);
  }
  return '';
}

function warnSupportByteLimitDrops() {
  if (!supportWriteByteLimitDrops) return;
  const count = supportWriteByteLimitDrops;
  supportWriteByteLimitDrops = 0;
  console.warn(`[Bridge][dev] Dropped ${count} support log ${count === 1 ? 'line' : 'lines'} (write queue byte limit)`);
}

async function drainSupportWrites() {
  while (supportWriteQueue.length) {
    const { filePath, serialized, maxBytes, bytes, containsRaw, finish } = supportWriteQueue.shift();
    let destination;
    try {
      const target = await resolveQueuedSupportLogPath(filePath);
      destination = target?.destination || '';
      if (!target) {
        supportWriteDroppedLines += 1;
        continue;
      }
      let { stats } = target;
      if (!stats) await fs.promises.mkdir(path.dirname(destination), { recursive: true });
      const extraBytes = stats && checkedSupportFormat(stats) === 'unterminated' ? 1 : 0;
      if (stats && stats.size + BigInt(bytes + extraBytes) > BigInt(maxBytes)) {
        try {
          await rotateSupportLog(destination, stats);
          stats = null;
        } catch (err) {
          warnDevLogWrite(`[Bridge][dev] Failed to rotate support log at ${destination}: ${err?.message || err}`);
        }
      }
      await appendSupportLine(destination, stats, serialized, bytes, containsRaw);
    } catch (err) {
      supportWriteDroppedLines += 1;
      warnDevLogWrite(`[Bridge][dev] Failed to write support log to ${filePath}: ${err?.message || err}`);
    } finally {
      supportWriteBytes -= bytes;
      finish?.(destination);
    }
  }
  if (supportWriteDroppedLines) {
    console.warn(`[Bridge][dev] Dropped ${supportWriteDroppedLines} support log lines (queue full or write failed)`);
    supportWriteDroppedLines = 0;
  }
  warnSupportByteLimitDrops();
  supportWriteActive = null;
}

export function enqueueSupportWrite(filePath, entry, maxBytes, needsDestination) {
  const serialized = `${JSON.stringify(entry)}\n`;
  const bytes = Buffer.byteLength(serialized);
  if (supportWriteBytes + bytes > SUPPORT_WRITE_QUEUE_MAX_BYTES) {
    supportWriteByteLimitDrops += 1;
    if (!supportWriteActive) warnSupportByteLimitDrops();
    return;
  }
  if (supportWriteQueue.length + Number(Boolean(supportWriteActive)) >= SUPPORT_WRITE_QUEUE_LIMIT) {
    supportWriteDroppedLines += 1;
    return;
  }
  const result = needsDestination ? Promise.withResolvers() : undefined;
  supportWriteQueue.push({
    filePath,
    serialized,
    maxBytes,
    bytes,
    containsRaw: entryContainsRawBody(entry),
    finish: result?.resolve,
  });
  supportWriteBytes += bytes;
  supportWriteActive ??= drainSupportWrites();
  return result?.promise;
}
