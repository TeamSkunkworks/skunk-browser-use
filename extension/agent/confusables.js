export const SKELETON_INVISIBLE = /[\p{Cf}\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/u;
export const SKELETON_MARK = /\p{M}/u;

export const CONFUSABLE_LATIN = new Map([
  ['А', 'A'], ['В', 'B'], ['Е', 'E'], ['Н', 'H'], ['К', 'K'], ['М', 'M'], ['О', 'O'], ['Р', 'P'], ['С', 'C'], ['Т', 'T'], ['Х', 'X'], ['У', 'Y'],
  ['а', 'a'], ['е', 'e'], ['о', 'o'], ['р', 'p'], ['с', 'c'], ['у', 'y'], ['х', 'x'],
  ['Ѕ', 'S'], ['ѕ', 's'], ['Ԁ', 'D'], ['ԁ', 'd'], ['І', 'I'], ['і', 'i'], ['Ј', 'J'], ['ј', 'j'], ['к', 'k'], ['һ', 'h'],
  ['Ν', 'N'], ['Ο', 'O'], ['Ε', 'E'], ['Α', 'A'], ['Τ', 'T'], ['Ι', 'I'], ['Ρ', 'P'], ['Ϲ', 'C'],
  ['Β', 'B'], ['Η', 'H'], ['Κ', 'K'], ['Μ', 'M'], ['Υ', 'Y'], ['Χ', 'X'], ['Ζ', 'Z'],
  ['ο', 'o'], ['ν', 'v'], ['ι', 'i'], ['ρ', 'p'], ['ϲ', 'c'], ['α', 'a'], ['κ', 'k'], ['υ', 'u'],
  ['ı', 'i'], ['ɩ', 'i'], ['ɑ', 'a'], ['ɡ', 'g'],
]);

const AMBIGUOUS_LATIN = [['у', 'u'], ['У', 'U']];
const CONFUSABLE_LATIN_ALT = new Map([...CONFUSABLE_LATIN, ...AMBIGUOUS_LATIN]);

export function latinSkeletons(source) {
  const text = String(source ?? '');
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
  return [CONFUSABLE_LATIN, CONFUSABLE_LATIN_ALT].map((table) => {
    let skeleton = '';
    const origin = [];
    for (const { piece, start, end } of pieces) {
      const mapped = table.get(piece) ?? piece;
      skeleton += mapped;
      for (let j = 0; j < mapped.length; j += 1) origin.push({ start, end });
    }
    return { skeleton, origin };
  });
}

const LETTER_RUN = /\p{L}+/gu;
const LATIN_LETTER = /\p{Script=Latin}/u;
const CYRILLIC_OR_GREEK_LETTER = /[\p{Script=Cyrillic}\p{Script=Greek}]/u;

export function mixesLatinWithCyrillicOrGreek(text) {
  for (const [run] of String(text ?? '').matchAll(LETTER_RUN)) {
    if (LATIN_LETTER.test(run) && CYRILLIC_OR_GREEK_LETTER.test(run)) return true;
  }
  return false;
}
