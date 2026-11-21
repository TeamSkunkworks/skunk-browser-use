export const SKELETON_INVISIBLE = /[\p{Cf}\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/u;
export const SKELETON_MARK = /\p{M}/u;

export const CONFUSABLE_LATIN = new Map([
  ['А', 'A'], ['В', 'B'], ['Е', 'E'], ['Н', 'H'], ['К', 'K'], ['М', 'M'], ['О', 'O'], ['Р', 'P'], ['С', 'C'], ['Т', 'T'], ['Х', 'X'],
  ['а', 'a'], ['е', 'e'], ['о', 'o'], ['р', 'p'], ['с', 'c'], ['у', 'y'], ['х', 'x'],
  ['Ѕ', 'S'], ['ѕ', 's'], ['Ԁ', 'D'], ['ԁ', 'd'], ['І', 'I'], ['і', 'i'], ['Ј', 'J'], ['ј', 'j'],
  ['Ν', 'N'], ['Ο', 'O'], ['Ε', 'E'], ['Α', 'A'], ['Τ', 'T'], ['Ι', 'I'], ['Ρ', 'P'], ['Ϲ', 'C'],
  ['Β', 'B'], ['Η', 'H'], ['Κ', 'K'], ['Μ', 'M'], ['Υ', 'Y'], ['Χ', 'X'], ['Ζ', 'Z'],
  ['ο', 'o'], ['ν', 'v'], ['ι', 'i'], ['ρ', 'p'], ['ϲ', 'c'],
]);

const CONFUSABLE_LATIN_ALT = new Map([...CONFUSABLE_LATIN, ['у', 'u'], ['У', 'U']]);

export function latinSkeletons(text) {
  const chars = [...String(text ?? '').normalize('NFKD')].filter((char) => !SKELETON_INVISIBLE.test(char) && !SKELETON_MARK.test(char));
  return [CONFUSABLE_LATIN, CONFUSABLE_LATIN_ALT].map((table) => chars.map((char) => table.get(char) ?? char).join(''));
}
