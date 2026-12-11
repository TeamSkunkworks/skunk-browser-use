export const MESSAGE_CONTRACT_ID = 'bridge-messages-1';

export const EXTENSION_SOURCES = Object.freeze([
  '_locales/en/messages.json',
  '_locales/ko/messages.json',
  'agent-backend.js',
  'agent/agent-loop.js',
  'agent/cdp-controller.js',
  'agent/confusables.js',
  'agent/dom-snapshot.js',
  'agent/exec-scope.js',
  'agent/gif-encoder.js',
  'agent/gif-frames.js',
  'agent/gif-worker-client.js',
  'agent/gif-worker.js',
  'agent/ignore-error.js',
  'agent/interaction-scope.js',
  'agent/limit-outcomes.js',
  'agent/page-fingerprint.js',
  'agent/page-scripts/click.js',
  'agent/page-scripts/control.js',
  'agent/page-scripts/input.js',
  'agent/page-scripts/mcp-activation.js',
  'agent/page-scripts/read.js',
  'agent/page-scripts/scroll.js',
  'agent/page-scripts/settle.js',
  'agent/page-scripts/shared.js',
  'agent/page-scripts/upload.js',
  'agent/page-tools.js',
  'agent/read-result-limits.js',
  'agent/replay.js',
  'agent/result-schema.js',
  'agent/risky-actions.js',
  'agent/run-metrics.js',
  'agent/scheduler.js',
  'agent/screen-capture.js',
  'answer-tables.js',
  'background.js',
  'bridge-client.js',
  'build-identity.js',
  'chat-scroll.js',
  'connection-diagnostics.js',
  'context-menu-goal.js',
  'copy-feedback.js',
  'drawer-focus.js',
  'gif-object-url.js',
  'header-tab.js',
  'history-export.js',
  'history-limit-settings.js',
  'history-summary.js',
  'history-view.js',
  'i18n.js',
  'locales/modules.js',
  'locales/panel.js',
  'manifest.json',
  'markdown-entities.js',
  'markdown.js',
  'mcp-panel.js',
  'mcp-policy.js',
  'mcp-shared.js',
  'metrics-table.js',
  'model-options.js',
  'resume-draft.js',
  'risky-host-rules.js',
  'risky-host-settings.js',
  'run-history.js',
  'scheduled-notifications.js',
  'scheduled-runner.js',
  'scheduled-watch-tab.html',
  'scheduled-watch-tabs.js',
  'scheduled-watch.js',
  'secret-settings.js',
  'secret-values.js',
  'settings-transfer.js',
  'shortcut-batch.js',
  'shortcut-template.js',
  'sidepanel.css',
  'sidepanel.html',
  'sidepanel.js',
  'site-note-settings.js',
  'site-notes.js',
  'slash-query.js',
  'status-verifier.js',
  'submit-gate.js',
  'ui-icons.js',
  'ui-theme.js',
  'user-image-input.js',
  'user-images.js',
  'user-instructions.js',
]);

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

export function extensionSourceRevision() {
  return hashExtensionSources();
}
