import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXTENSION_SOURCES, MESSAGE_CONTRACT_ID } from '../extension/build-identity.js';

const BRIDGE_DIR = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_DIR = path.resolve(BRIDGE_DIR, '../extension');
const MISSING = Buffer.from('missing');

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

function bridgeNames() {
  return fs.readdirSync(BRIDGE_DIR).filter((name) => name.endsWith('.js')).sort();
}

function statSignature(dir, names) {
  return names.map((name) => {
    try {
      const stats = fs.statSync(path.join(dir, ...name.split('/')));
      return `${name}:${stats.size}:${stats.mtimeMs}`;
    } catch {
      return `${name}:missing`;
    }
  }).join('\n');
}

const runningRevision = (() => {
  try {
    return hashEntries(readNamed(BRIDGE_DIR, bridgeNames()));
  } catch {
    return null;
  }
})();

export function bridgeRevision() {
  return runningRevision;
}

let bridgeSourceCache;
export function bridgeSourceRevision() {
  try {
    const names = bridgeNames();
    const signature = statSignature(BRIDGE_DIR, names);
    if (bridgeSourceCache?.signature === signature) return bridgeSourceCache.value;
    const value = hashEntries(readNamed(BRIDGE_DIR, names));
    bridgeSourceCache = { signature, value };
    return value;
  } catch {
    return null;
  }
}

let extensionSourceCache;
export function extensionSourceRevision() {
  try {
    const signature = statSignature(EXTENSION_DIR, EXTENSION_SOURCES);
    if (extensionSourceCache?.signature === signature) return extensionSourceCache.value;
    const value = hashEntries(readNamed(EXTENSION_DIR, EXTENSION_SOURCES));
    extensionSourceCache = { signature, value };
    return value;
  } catch {
    return null;
  }
}

export { MESSAGE_CONTRACT_ID };
