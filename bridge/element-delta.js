import { observationEntries } from '../extension/agent/dom-snapshot.js';

export const ELEMENT_DELTA_CHAIN_LIMIT = 3;
export const ELEMENT_DELTA_MAX_RATIO = 0.7;

export function elementLineMap(items) {
  const lines = new Map();
  for (const entry of observationEntries(items)) {
    if (!entry.ref) return null;
    lines.set(entry.ref, entry.region ? `${entry.line} region=${entry.region}` : entry.line);
  }
  return lines;
}

export function diffElementLines(previous, next) {
  const changed = [];
  for (const [ref, line] of next) {
    if (previous.get(ref) !== line) changed.push(line);
  }
  const gone = [];
  for (const ref of previous.keys()) {
    if (!next.has(ref)) gone.push(ref);
  }
  return { changed, gone };
}

export function elementDeltaText({ changed, gone }) {
  return [...changed, gone.length ? `gone: ${gone.join(', ')}` : ''].filter(Boolean).join('\n');
}

export function pagePath(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch (_) {
    return '';
  }
}
