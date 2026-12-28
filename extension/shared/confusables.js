const SKELETON_INVISIBLE = /[\p{Cf}\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/u;
const SKELETON_MARK = /\p{M}/u;

const CONFUSABLE_LATIN = new Map([
  ['А', 'A'], ['В', 'B'], ['Е', 'E'], ['Н', 'H'], ['К', 'K'], ['М', 'M'], ['О', 'O'], ['Р', 'P'], ['С', 'C'], ['Т', 'T'], ['Х', 'X'], ['У', 'Y'],
  ['а', 'a'], ['е', 'e'], ['о', 'o'], ['р', 'p'], ['с', 'c'], ['у', 'y'], ['х', 'x'],
  ['Ѕ', 'S'], ['ѕ', 's'], ['Ԁ', 'D'], ['ԁ', 'd'], ['І', 'I'], ['і', 'i'], ['Ј', 'J'], ['ј', 'j'], ['к', 'k'], ['һ', 'h'],
  ['Ν', 'N'], ['Ο', 'O'], ['Ε', 'E'], ['Α', 'A'], ['Τ', 'T'], ['Ι', 'I'], ['Ρ', 'P'], ['Ϲ', 'C'],
  ['Β', 'B'], ['Η', 'H'], ['Κ', 'K'], ['Μ', 'M'], ['Υ', 'Y'], ['Χ', 'X'], ['Ζ', 'Z'],
  ['ο', 'o'], ['ν', 'v'], ['ι', 'i'], ['ρ', 'p'], ['ϲ', 'c'], ['α', 'a'], ['κ', 'k'], ['υ', 'u'],
  ['ı', 'i'], ['ɩ', 'i'], ['ɑ', 'a'], ['ɡ', 'g'],
]);

const AMBIGUOUS_LATIN = new Map([
  ['у', 'u'],
  ['У', 'U'],
]);
const CONFUSABLE_LATIN_ALT = new Map([...CONFUSABLE_LATIN, ...AMBIGUOUS_LATIN]);
const MAX_AMBIGUOUS_PER_WORD = 8;
const LETTER = /\p{L}/u;

function collectPieces(text) {
  const pieces = [];
  let i = 0;
  for (const char of text) {
    const start = i;
    i += char.length;
    if (SKELETON_INVISIBLE.test(char)) continue;
    for (const piece of char.normalize('NFKD')) {
      if (SKELETON_INVISIBLE.test(piece) || SKELETON_MARK.test(piece)) continue;
      pieces.push({ piece, start, end: i });
    }
  }
  return pieces;
}

function renderSkeleton(pieces, table) {
  let skeleton = '';
  const origin = [];
  for (const { piece, start, end } of pieces) {
    const mapped = table.get(piece) ?? piece;
    skeleton += mapped;
    for (let j = 0; j < mapped.length; j += 1) origin.push({ start, end });
  }
  return { skeleton, origin };
}

export function latinSkeletons(source) {
  const pieces = collectPieces(String(source ?? ''));
  return [CONFUSABLE_LATIN, CONFUSABLE_LATIN_ALT].map((table) => renderSkeleton(pieces, table));
}

const skeletonPieceCache = new Map();

function skeletonPieces(char) {
  const cached = skeletonPieceCache.get(char);
  if (cached) return cached;
  const pieces = [];
  if (!SKELETON_INVISIBLE.test(char)) {
    for (const piece of char.normalize('NFKD')) {
      if (SKELETON_INVISIBLE.test(piece) || SKELETON_MARK.test(piece)) continue;
      pieces.push(piece);
    }
  }
  skeletonPieceCache.set(char, pieces);
  return pieces;
}

function renderSkeletonText(text, table) {
  let skeleton = '';
  for (const char of text) {
    for (const piece of skeletonPieces(char)) skeleton += table.get(piece) ?? piece;
  }
  return skeleton;
}

export function latinSkeletonStrings(source) {
  const text = String(source ?? '');
  let primary = '';
  let ambiguous = false;
  for (const char of text) {
    for (const piece of skeletonPieces(char)) {
      if (AMBIGUOUS_LATIN.has(piece)) ambiguous = true;
      primary += CONFUSABLE_LATIN.get(piece) ?? piece;
    }
  }
  return ambiguous ? [primary, renderSkeletonText(text, CONFUSABLE_LATIN_ALT)] : [primary];
}

function addAmbiguousCombinations(skeletons, pieces, base, indices) {
  if (indices.length === 0 || indices.length > MAX_AMBIGUOUS_PER_WORD) return;
  const total = 2 ** indices.length;
  for (let mask = 1; mask < total; mask += 1) {
    const chars = base.slice();
    for (let bit = 0; bit < indices.length; bit += 1) {
      if (((mask >> bit) & 1) === 0) continue;
      const index = indices[bit];
      chars[index] = AMBIGUOUS_LATIN.get(pieces[index].piece);
    }
    skeletons.add(chars.join(''));
  }
}

export function clickNameSkeletons(source) {
  const pieces = collectPieces(String(source ?? ''));
  const primary = pieces.map(({ piece }) => CONFUSABLE_LATIN.get(piece) ?? piece);
  const skeletons = new Set([
    primary.join(''),
    pieces.map(({ piece }) => CONFUSABLE_LATIN_ALT.get(piece) ?? piece).join(''),
  ]);
  const ambiguousAll = [];
  for (let index = 0; index < pieces.length; index += 1) {
    if (AMBIGUOUS_LATIN.has(pieces[index].piece)) ambiguousAll.push(index);
  }
  if (ambiguousAll.length <= MAX_AMBIGUOUS_PER_WORD) {
    addAmbiguousCombinations(skeletons, pieces, primary, ambiguousAll);
    return [...skeletons];
  }
  let word = [];
  const addWordVariants = () => {
    const ambiguous = word.filter((index) => AMBIGUOUS_LATIN.has(pieces[index].piece));
    word = [];
    addAmbiguousCombinations(skeletons, pieces, primary, ambiguous);
  };
  pieces.forEach((item, index) => {
    if (LETTER.test(item.piece)) word.push(index);
    else addWordVariants();
  });
  addWordVariants();
  return [...skeletons];
}

const LETTER_RUN = /\p{L}+/gu;
const LATIN_LETTER = /\p{Script=Latin}/u;
const CYRILLIC_OR_GREEK_LETTER = /[\p{Script=Cyrillic}\p{Script=Greek}]/u;

export function mixesLatinWithCyrillicOrGreek(text) {
  let cleaned = '';
  for (const char of String(text ?? '')) {
    for (const piece of skeletonPieces(char)) cleaned += piece;
  }
  for (const [run] of cleaned.matchAll(LETTER_RUN)) {
    if (LATIN_LETTER.test(run) && CYRILLIC_OR_GREEK_LETTER.test(run)) return true;
  }
  return false;
}
