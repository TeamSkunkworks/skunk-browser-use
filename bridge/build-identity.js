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

function bridgeEntries() {
  const names = fs.readdirSync(BRIDGE_DIR).filter((name) => name.endsWith('.js')).sort();
  return readNamed(BRIDGE_DIR, names);
}

let runningRevision;
export function bridgeRevision() {
  try {
    runningRevision ??= hashEntries(bridgeEntries());
    return runningRevision;
  } catch {
    return null;
  }
}

export function bridgeSourceRevision() {
  try {
    return hashEntries(bridgeEntries());
  } catch {
    return null;
  }
}

export function extensionSourceRevision() {
  try {
    return hashEntries(readNamed(EXTENSION_DIR, EXTENSION_SOURCES));
  } catch {
    return null;
  }
}

export { MESSAGE_CONTRACT_ID };
