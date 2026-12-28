import fs from 'node:fs';
import path from 'node:path';
import { fileIdentity, foldPath, sameSupportLogFile, warnDevLogWrite, warnRestrictionFailure } from './dev-log-files.js';
import {
  appendRawLine, isWindowsRawWriter, resetRawFile, restrictOverride, rotateRawLogIfNeeded, writeWindowsRawLog,
} from './dev-log-raw-file.js';
import { defaultSupportSibling, knownSupportDestination, resolveQueuedSupportLogPath } from './dev-log-support-writer.js';

const SEEN_PREAMBLES_LIMIT = 500;
const RAW_WRITE_QUEUE_LIMIT = 32;

const seenPreambles = new Map();
const preambleGenerations = new Map();
const rawWriteQueue = [];
let rawWriteActive = null;
let rawWriteGeneration = 0;
const rawWriteFlushWaiters = [];
let rawWriteDroppedLines = 0;
let rawQueueFullWarningLogged = false;

export function resetRawWrites() {
  seenPreambles.clear();
  preambleGenerations.clear();
  rawWriteDroppedLines = 0;
  rawQueueFullWarningLogged = false;
  resetRawFile();
  rawWriteGeneration += 1;
  rawWriteQueue.length = 0;
  if (!rawWriteActive) settleRawWriteFlush();
}

export function flushRawWrites() {
  return rawWriteActive || rawWriteQueue.length
    ? new Promise((resolve) => rawWriteFlushWaiters.push(resolve))
    : undefined;
}

export function writeRawLog(rawPath, buildRawSerialized, preambleHash, maxBytes, supportPath, supportWrite) {
  const windows = isWindowsRawWriter();
  if (windows || supportPath || rawWriteActive) {
    enqueueRawWrite(path.resolve(rawPath), buildRawSerialized, preambleHash, maxBytes, supportPath, supportWrite, windows);
    return;
  }
  try {
    writeRawEntry(rawPath, buildRawSerialized, preambleHash, maxBytes, []);
  } catch (err) {
    warnRawWrite(rawPath, err);
  }
}

function preambleStateKey(filePath) {
  return foldPath(filePath);
}

function preambleGeneration(filePath) {
  return preambleGenerations.get(preambleStateKey(filePath)) || 0;
}

function bumpPreambleGeneration(filePath) {
  const key = preambleStateKey(filePath);
  if (!seenPreambles.has(key) && !preambleGenerations.has(key)) return;
  preambleGenerations.set(key, (preambleGenerations.get(key) || 0) + 1);
}

function preambleBodyPreserved(filePath, hash) {
  const record = seenPreambles.get(preambleStateKey(filePath))?.get(hash);
  if (!record || record.generation !== preambleGeneration(filePath)) return false;
  return record.identity !== null && record.identity === fileIdentity(filePath);
}

function rememberPreambleBody(filePath, hash) {
  const key = preambleStateKey(filePath);
  let seen = seenPreambles.get(key);
  if (!seen) {
    if (seenPreambles.size >= SEEN_PREAMBLES_LIMIT) seenPreambles.delete(seenPreambles.keys().next().value);
    seen = new Map();
    seenPreambles.set(key, seen);
  }
  if (seen.has(hash)) seen.delete(hash);
  else if (seen.size >= SEEN_PREAMBLES_LIMIT) seen.delete(seen.keys().next().value);
  seen.set(hash, { generation: preambleGeneration(filePath), identity: fileIdentity(filePath) });
}

function planRawSerialized(filePath, buildSerialized, preambleHash) {
  const omitted = preambleHash ? preambleBodyPreserved(filePath, preambleHash) : false;
  return { omitted, serialized: buildSerialized(omitted) };
}

function replanRawSerialized(filePath, buildSerialized, preambleHash, plan) {
  if (!preambleHash) return plan;
  const omitted = preambleBodyPreserved(filePath, preambleHash);
  return omitted === plan.omitted ? plan : { omitted, serialized: buildSerialized(omitted) };
}

function rememberWrittenPreamble(filePath, preambleHash, omitted) {
  if (preambleHash && !omitted) rememberPreambleBody(filePath, preambleHash);
}

function settleRawWriteFlush() {
  if (rawWriteActive || rawWriteQueue.length) return;
  if (rawWriteDroppedLines > 1) {
    console.warn(`[Bridge][dev] Dropped ${rawWriteDroppedLines} dev log lines while the write queue was full`);
  }
  rawWriteDroppedLines = 0;
  rawQueueFullWarningLogged = false;
  const waiters = rawWriteFlushWaiters.splice(0);
  for (const resolve of waiters) resolve();
}

async function drainRawWrites() {
  while (rawWriteQueue.length) {
    const job = rawWriteQueue.shift();
    rawWriteActive.lines = 1;
    try {
      await writeQueuedRawEntries(job);
    } catch (err) {
      if (job.generation === rawWriteGeneration) warnRawWrite(job.filePath, err);
    }
  }
  rawWriteActive = null;
  settleRawWriteFlush();
}

function warnRawWrite(filePath, err) {
  warnDevLogWrite(`[Bridge][dev] Failed to write dev log to ${filePath}: ${err?.message || err}`);
}

function warnRawQueueFull(filePath) {
  rawWriteDroppedLines += 1;
  if (rawQueueFullWarningLogged) return;
  rawQueueFullWarningLogged = true;
  console.warn(`[Bridge][dev] Failed to write dev log to ${filePath}: dev log write queue is full`);
}

function enqueueRawWrite(filePath, buildSerialized, preambleHash, maxBytes, supportPath, supportWrite, windows) {
  if (rawWriteQueue.length + (rawWriteActive?.lines ?? 0) >= RAW_WRITE_QUEUE_LIMIT) {
    warnRawQueueFull(filePath);
    return;
  }
  rawWriteQueue.push({ filePath, buildSerialized, preambleHash, maxBytes, supportPath, supportWrite, windows, generation: rawWriteGeneration });
  if (!rawWriteActive) {
    rawWriteActive = { lines: 0 };
    void drainRawWrites();
  }
}

async function ensureQueuedRawOwner(resolvedPath, supportPaths, generation) {
  if (generation !== rawWriteGeneration) return true;
  try {
    restrictOverride?.(resolvedPath);
    await writeWindowsRawLog(resolvedPath, [], supportPaths, false);
    return true;
  } catch (err) {
    if (generation !== rawWriteGeneration) return true;
    warnRestrictionFailure(resolvedPath, err);
    return false;
  }
}

async function appendQueuedRawLog(file, lines, supportPaths, generation) {
  try {
    if (generation !== rawWriteGeneration) return false;
    if (restrictOverride) {
      await writeWindowsRawLog(file, [], supportPaths, true);
      if (generation !== rawWriteGeneration) return false;
      restrictOverride(file);
    }
    if (generation !== rawWriteGeneration || supportPaths.some((support) => sameSupportLogFile(file, support))) return false;
    await writeWindowsRawLog(file, lines, supportPaths, true);
    return true;
  } catch (err) {
    if (generation !== rawWriteGeneration) return false;
    warnRestrictionFailure(file, err);
    return false;
  }
}

async function resolveRawSupportPath(job) {
  const written = await job.supportWrite;
  if (written !== undefined || job.generation !== rawWriteGeneration) return written;
  return (await resolveQueuedSupportLogPath(job.supportPath))?.destination || '';
}

async function writeQueuedRawEntries(job) {
  const { filePath, buildSerialized, preambleHash, maxBytes, supportPath, generation, windows } = job;
  if (generation !== rawWriteGeneration) return;
  const supportPaths = [];
  let destination;
  if (supportPath) {
    if (windows) {
      destination = await resolveRawSupportPath(job);
      if (generation !== rawWriteGeneration) return;
    }
    supportPaths.push(supportPath);
    for (let attempt = 1; attempt < 4; attempt += 1) {
      supportPaths.push(defaultSupportSibling(supportPaths.at(-1)));
    }
    if (restrictOverride || supportPaths.slice(1).some((support) => sameSupportLogFile(filePath, support))) {
      let effective = windows ? destination : (restrictOverride ? undefined : knownSupportDestination(supportPath));
      if (effective === undefined) effective = await resolveRawSupportPath(job);
      if (generation !== rawWriteGeneration) return;
      supportPaths.length = 1;
      if (effective && effective !== supportPath) supportPaths.push(effective);
    }
  }
  if (!windows) {
    writeRawEntry(filePath, buildSerialized, preambleHash, maxBytes, supportPaths);
    return;
  }

  const resolvedPath = filePath;
  if (supportPaths.some((support) => sameSupportLogFile(resolvedPath, support))) return;
  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  let plan = planRawSerialized(resolvedPath, buildSerialized, preambleHash);
  try {
    let rotated = rotateRawLogIfNeeded(
      resolvedPath,
      Buffer.byteLength(plan.serialized),
      maxBytes,
      supportPaths,
      bumpPreambleGeneration,
      (rotatedPath) => ensureQueuedRawOwner(rotatedPath, supportPaths, generation),
    );
    if (rotated && typeof rotated.then === 'function') rotated = await rotated;
    if (rotated === false || generation !== rawWriteGeneration) return;
  } catch (err) {
    if (generation !== rawWriteGeneration) return;
    warnDevLogWrite(`[Bridge][dev] Failed to rotate dev log at ${filePath}: ${err?.message || err}`);
  }

  plan = replanRawSerialized(resolvedPath, buildSerialized, preambleHash, plan);
  const lines = [plan.serialized];
  if (!preambleHash && !restrictOverride && rawWriteQueue.length) {
    const existingBytes = fs.lstatSync(resolvedPath, { throwIfNoEntry: false })?.size ?? 0;
    let bytes = existingBytes + Buffer.byteLength(plan.serialized);
    while (bytes < maxBytes && rawWriteQueue.length) {
      const next = rawWriteQueue[0];
      if (!next.windows || next.generation !== generation || next.filePath !== filePath
        || next.preambleHash || next.maxBytes !== maxBytes || next.supportPath !== supportPath) break;
      let serialized;
      try {
        serialized = next.buildSerialized(false);
      } catch {
        break;
      }
      const nextBytes = Buffer.byteLength(serialized);
      if (bytes + nextBytes > maxBytes) break;
      if (supportPath) {
        const nextDestination = await resolveRawSupportPath(next);
        if (generation !== rawWriteGeneration) return;
        if (nextDestination !== destination) break;
      }
      rawWriteQueue.shift();
      rawWriteActive.lines += 1;
      lines.push(serialized);
      bytes += nextBytes;
    }
  }
  if (!await appendQueuedRawLog(resolvedPath, lines, supportPaths, generation)) return;
  if (generation === rawWriteGeneration) rememberWrittenPreamble(resolvedPath, preambleHash, plan.omitted);
}

function writeRawEntry(filePath, buildSerialized, preambleHash, maxBytes, supportPaths) {
  const resolvedPath = path.resolve(filePath);
  if (supportPaths.some((support) => sameSupportLogFile(resolvedPath, support))) return false;
  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  let plan = planRawSerialized(resolvedPath, buildSerialized, preambleHash);
  try {
    if (rotateRawLogIfNeeded(resolvedPath, Buffer.byteLength(plan.serialized), maxBytes, supportPaths, bumpPreambleGeneration) === false) return false;
  } catch (err) {
    warnDevLogWrite(`[Bridge][dev] Failed to rotate dev log at ${filePath}: ${err?.message || err}`);
  }
  plan = replanRawSerialized(resolvedPath, buildSerialized, preambleHash, plan);
  if (!appendRawLine(resolvedPath, plan.serialized, supportPaths)) return false;
  rememberWrittenPreamble(resolvedPath, preambleHash, plan.omitted);
  return true;
}
