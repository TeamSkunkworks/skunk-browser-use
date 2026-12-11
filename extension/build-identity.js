import { BRIDGE_SHARED_SOURCES, EXTENSION_SOURCES, MESSAGE_CONTRACT_ID } from './build-constants.js';

export { BRIDGE_SHARED_SOURCES, EXTENSION_SOURCES, MESSAGE_CONTRACT_ID };

const MISSING = new TextEncoder().encode('missing');

function isNode() {
  return globalThis.process?.release?.name === 'node';
}

async function readSource(rel) {
  if (isNode()) {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const root = path.dirname(fileURLToPath(import.meta.url));
    try {
      return fs.readFileSync(path.join(root, ...rel.split('/')));
    } catch {
      return MISSING;
    }
  }
  try {
    const response = await fetch(new URL(rel, import.meta.url));
    if (!response.ok) return MISSING;
    return new Uint8Array(await response.arrayBuffer());
  } catch {
    return MISSING;
  }
}

export async function revisionFromEntries(entries) {
  if (isNode()) {
    const { createHash } = await import('node:crypto');
    const hash = createHash('sha256');
    for (const [name, bytes] of entries) {
      hash.update(name);
      hash.update('\0');
      hash.update(bytes);
      hash.update('\0');
    }
    return hash.digest('hex').slice(0, 12);
  }
  const encoder = new TextEncoder();
  const chunks = [];
  for (const [name, bytes] of entries) {
    const body = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    chunks.push(encoder.encode(name), encoder.encode('\0'), body, encoder.encode('\0'));
  }
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.length;
  }
  const digest = await crypto.subtle.digest('SHA-256', joined);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('').slice(0, 12);
}

async function hashExtensionSources() {
  const entries = await Promise.all(EXTENSION_SOURCES.map(async (name) => [name, await readSource(name)]));
  return revisionFromEntries(entries);
}

let cachedRevision = hashExtensionSources();
cachedRevision.catch(() => {});

export function extensionRevision() {
  return cachedRevision;
}
