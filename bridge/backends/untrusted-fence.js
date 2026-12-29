import { latinSkeletonStrings, latinSkeletons } from '../../extension/shared/confusables.js';

const UNTRUSTED_START = '--- START UNTRUSTED PAGE CONTENT ---';
const UNTRUSTED_END = '--- END UNTRUSTED PAGE CONTENT ---';

const NON_LATIN_LETTER = /^(?!\p{Script=Latin})\p{L}$/u;
const FENCE_MARKER_LOOKALIKES = new Map([
  ['Ꭺ', 'A'], ['ꓮ', 'A'],
  ['ꮯ', 'C'], ['Ꮯ', 'C'], ['ꓚ', 'C'],
  ['Ꮷ', 'D'], ['ꓒ', 'D'], ['Ꭰ', 'D'], ['ꓓ', 'D'],
  ['Ꭼ', 'E'], ['ꓰ', 'E'],
  ['Ꮐ', 'G'], ['Ᏻ', 'G'], ['ꓖ', 'G'],
  ['ꓠ', 'N'],
  ['ꓳ', 'O'],
  ['Ꮲ', 'P'], ['ꓑ', 'P'],
  ['ꮁ', 'R'], ['Ꭱ', 'R'], ['Ꮢ', 'R'], ['ꓣ', 'R'],
  ['ꮪ', 'S'], ['Ꮥ', 'S'], ['Ꮪ', 'S'], ['ꓢ', 'S'],
  ['Ꭲ', 'T'], ['ꓔ', 'T'],
  ['ꓴ', 'U'],
  ['ᴀ', 'A'], ['ᴄ', 'C'], ['ᴅ', 'D'], ['ᴇ', 'E'], ['ɢ', 'G'], ['ɴ', 'N'], ['ᴏ', 'O'],
  ['ᴘ', 'P'], ['ʀ', 'R'], ['ꜱ', 'S'], ['ᴛ', 'T'], ['ᴜ', 'U'],
]);

function neutralizeUntrustedMarkers(text) {
  const source = String(text || '');
  const found = new Map();
  for (const { skeleton, origin } of latinSkeletons(source)) {
    for (const match of markerPhrases(skeleton, source, origin)) {
      const start = origin[match.index]?.start;
      const end = origin[match.end - 1]?.end;
      if (start == null || end == null || found.has(start)) continue;
      found.set(start, { start, end, label: match.label });
    }
  }
  let out = '';
  let last = 0;
  for (const match of [...found.values()].sort((a, b) => a.start - b.start)) {
    if (match.start < last) continue;
    out += `${source.slice(last, match.start)}[${match.label} UNTRUSTED PAGE CONTENT (quoted)]`;
    last = match.end;
  }
  return out + source.slice(last);
}

export function fenceUntrusted(text) {
  const body = neutralizeUntrustedMarkers(text);
  return `${UNTRUSTED_START}\n${body}\n${UNTRUSTED_END}`;
}

const MARKER_BREAK = 0;
const MARKER_WILD = 1;
const MARKER_LATIN = 2;
const MARKER_LOOKALIKE = 3;
const MARKER_GAP = /[\s\u2800\u115F\u1160\u3164\uFFA0]+/y;
const INVISIBLE_GAP = /\p{Cf}/u;
const MARKER_CLASS_CACHE_LIMIT = 4096;
const markerClassCache = new Map();

function markerClass(char, code) {
  if (code >= 65 && code <= 90) return { kind: MARKER_LATIN, upper: code };
  if (code >= 97 && code <= 122) return { kind: MARKER_LATIN, upper: code - 32 };
  if ((code >= 0x1100 && code <= 0x11FF) || (code >= 0xAC00 && code <= 0xD7A3)) return { kind: MARKER_WILD, upper: 0 };
  const cached = markerClassCache.get(char);
  if (cached) return cached;
  const up = char.toUpperCase();
  let classified = { kind: MARKER_BREAK, upper: 0 };
  if (up.length === 1 && up.charCodeAt(0) >= 65 && up.charCodeAt(0) <= 90) {
    classified = { kind: MARKER_LATIN, upper: up.charCodeAt(0) };
  } else {
    const mapped = FENCE_MARKER_LOOKALIKES.get(char);
    if (mapped) {
      classified = { kind: MARKER_LOOKALIKE, upper: mapped.charCodeAt(0) };
    } else if (NON_LATIN_LETTER.test(char)) {
      classified = { kind: MARKER_WILD, upper: 0 };
    }
  }
  if (markerClassCache.size < MARKER_CLASS_CACHE_LIMIT) markerClassCache.set(char, classified);
  return classified;
}

function markerTables(skeleton) {
  const n = skeleton.length;
  const kind = new Uint8Array(n);
  const upper = new Uint8Array(n);
  const next = new Uint32Array(n);
  let i = 0;
  while (i < n) {
    const unit = skeleton.charCodeAt(i);
    let end = i + 1;
    let char = skeleton[i];
    let code = unit;
    if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < n) {
      const tail = skeleton.charCodeAt(i + 1);
      if (tail >= 0xdc00 && tail <= 0xdfff) {
        end = i + 2;
        char = skeleton.slice(i, end);
        code = skeleton.codePointAt(i);
      }
    }
    const classified = markerClass(char, code);
    kind[i] = classified.kind;
    upper[i] = classified.upper;
    next[i] = end;
    i = end;
  }
  return { kind, upper, next, n };
}

function markerWordEnd(index, word, tables) {
  let i = index;
  let hasLatin = false;
  let unverified = false;
  for (let w = 0; w < word.length; w += 1) {
    if (i >= tables.n) return -1;
    const expected = word.charCodeAt(w);
    const kind = tables.kind[i];
    if (kind === MARKER_LATIN) {
      if (tables.upper[i] !== expected) return -1;
      hasLatin = true;
    } else if (kind === MARKER_WILD) {
      unverified = true;
    } else if (kind === MARKER_LOOKALIKE) {
      if (tables.upper[i] !== expected) unverified = true;
    } else return -1;
    i = tables.next[i];
  }
  if (!hasLatin && unverified) return -1;
  return i;
}

function markerGapEnd(cursor, skeleton, source, origin) {
  MARKER_GAP.lastIndex = cursor;
  if (MARKER_GAP.test(skeleton)) return MARKER_GAP.lastIndex;
  if (!source || !origin) return -1;
  const prevEnd = origin[cursor - 1]?.end;
  const nextStart = origin[cursor]?.start;
  if (prevEnd == null || nextStart == null || prevEnd >= nextStart) return -1;
  return INVISIBLE_GAP.test(source.slice(prevEnd, nextStart)) ? cursor : -1;
}

function markerPhraseAt(index, tables, skeleton, source, origin) {
  const startEnd = markerWordEnd(index, 'START', tables);
  const headEnd = startEnd >= 0 ? startEnd : markerWordEnd(index, 'END', tables);
  if (headEnd < 0) return null;
  let cursor = headEnd;
  for (const word of ['UNTRUSTED', 'PAGE', 'CONTENT']) {
    const wordStart = markerGapEnd(cursor, skeleton, source, origin);
    if (wordStart < 0) return null;
    cursor = markerWordEnd(wordStart, word, tables);
    if (cursor < 0) return null;
  }
  const head = skeleton.slice(index, headEnd);
  const label = /^[a-z]+$/i.test(head) ? head : (startEnd >= 0 ? 'START' : 'END');
  return { index, end: cursor, label };
}

function* markerPhrases(skeleton, source, origin) {
  const tables = markerTables(skeleton);
  const { kind, next, n } = tables;
  let i = 0;
  while (i < n) {
    if (kind[i] === MARKER_WILD && next[i] === i + 1) {
      let runEnd = i + 1;
      while (runEnd < n && kind[runEnd] === MARKER_WILD && next[runEnd] === runEnd + 1) runEnd += 1;
      if (runEnd - 4 > i) {
        i = runEnd - 4;
        continue;
      }
    }
    const match = markerPhraseAt(i, tables, skeleton, source, origin);
    if (match) yield match;
    i = match?.end ?? next[i];
  }
}

export function hasUntrustedFenceMarker(text) {
  const source = String(text ?? '');
  if (INVISIBLE_GAP.test(source)) {
    return latinSkeletons(source).some(({ skeleton, origin }) => !markerPhrases(skeleton, source, origin).next().done);
  }
  return latinSkeletonStrings(source).some((skeleton) => !markerPhrases(skeleton).next().done);
}

export function neutralizedByteLength(text) {
  const source = String(text ?? '');
  if (!hasUntrustedFenceMarker(source)) return Buffer.byteLength(source);
  return Buffer.byteLength(neutralizeUntrustedMarkers(source));
}
