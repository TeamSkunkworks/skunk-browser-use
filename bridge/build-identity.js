import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BRIDGE_SHARED_SOURCES, EXTENSION_SOURCES, MESSAGE_CONTRACT_ID } from '../extension/build-constants.js';

const BRIDGE_DIR = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_DIR = path.resolve(BRIDGE_DIR, '../extension');
const MISSING = Buffer.from('missing');
const SOURCE_REVISION_TTL_MS = 1_000;

function hashEntries(entries) {
  const hash = crypto.createHash('sha256');
  for (const [name, bytes] of entries) {
    hash.update(name);
    hash.update('\0');
    hash.update(bytes);
    hash.update('\0');
  }
  return hash.digest('hex').slice(0, 12);
}

function readNamed(dir, names) {
  return names.map((name) => {
    try {
      return [name, fs.readFileSync(path.join(dir, ...name.split('/')))];
    } catch {
      return [name, MISSING];
    }
  });
}

function bridgeNames(dir = BRIDGE_DIR, prefix = '') {
  const names = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      names.push(...bridgeNames(path.join(dir, entry.name), rel));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      names.push(rel);
    }
  }
  return prefix ? names : names.sort();
}

function runningEntries() {
  return [
    ...readNamed(BRIDGE_DIR, bridgeNames()).map(([name, bytes]) => [`bridge/${name}`, bytes]),
    ...readNamed(EXTENSION_DIR, BRIDGE_SHARED_SOURCES).map(([name, bytes]) => [`extension/${name}`, bytes]),
  ];
}

function statSignature(dir, names) {
  return names.map((name) => {
    try {
      const stats = fs.statSync(path.join(dir, ...name.split('/')));
      return `${name}:${stats.size}:${stats.mtimeMs}`;
    } catch {
      return `${name}:missing`;
    }
  });
}

function bridgeSourceSignature() {
  return [
    ...statSignature(BRIDGE_DIR, bridgeNames()).map((line) => `bridge/${line}`),
    ...statSignature(EXTENSION_DIR, BRIDGE_SHARED_SOURCES).map((line) => `extension/${line}`),
  ].join('\n');
}

const runningRevision = (() => {
  try {
    return hashEntries(runningEntries());
  } catch {
    return null;
  }
})();

export function bridgeRevision() {
  return runningRevision;
}

function cacheSourceRevision(getSignature, getEntries) {
  let cache;
  return () => {
    const now = Date.now();
    if (cache && now >= cache.checkedAt && now - cache.checkedAt < SOURCE_REVISION_TTL_MS) {
      return cache.value;
    }
    try {
      const signature = getSignature();
      const value = cache?.signature === signature ? cache.value : hashEntries(getEntries());
      cache = { checkedAt: now, signature, value };
    } catch {
      cache = { checkedAt: now, value: null };
    }
    return cache.value;
  };
}

const getBridgeSourceRevision = cacheSourceRevision(bridgeSourceSignature, runningEntries);
const getExtensionSourceRevision = cacheSourceRevision(
  () => statSignature(EXTENSION_DIR, EXTENSION_SOURCES).join('\n'),
  () => readNamed(EXTENSION_DIR, EXTENSION_SOURCES),
);

export function bridgeSourceRevision() {
  return getBridgeSourceRevision();
}

export function extensionSourceRevision() {
  return getExtensionSourceRevision();
}

export { MESSAGE_CONTRACT_ID };
