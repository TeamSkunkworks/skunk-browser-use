export const MODIFIER_BITS = new Map([
  ['alt', 1], ['option', 1],
  ['ctrl', 2], ['control', 2],
  ['meta', 4], ['cmd', 4], ['command', 4], ['win', 4],
  ['shift', 8],
]);

export function modifierNames(modifiers) {
  const names = Array.isArray(modifiers) ? modifiers : String(modifiers || '').split('+');
  return names.map((name) => String(name || '').toLowerCase().trim()).filter(Boolean);
}

export function modifierBits(modifiers) {
  return modifierNames(modifiers).reduce((mod, name) => mod | (MODIFIER_BITS.get(name) || 0), 0);
}

const FUNCTION_KEYS = Object.fromEntries(Array.from({ length: 12 }, (_, index) => {
  const name = `F${index + 1}`;
  return [name.toLowerCase(), { key: name, code: name, vk: 112 + index }];
}));

const ENTER_KEY = { key: 'Enter', code: 'Enter', vk: 13, text: '\r' };
const SPACE_KEY = { key: ' ', code: 'Space', vk: 32, text: ' ' };

const NAMED_KEYS = {
  ...FUNCTION_KEYS,
  enter: ENTER_KEY,
  return: ENTER_KEY,
  numpadenter: { ...ENTER_KEY, code: 'NumpadEnter', isKeypad: true },
  tab: { key: 'Tab', code: 'Tab', vk: 9 },
  escape: { key: 'Escape', code: 'Escape', vk: 27 },
  esc: { key: 'Escape', code: 'Escape', vk: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  pagedown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  pageup: { key: 'PageUp', code: 'PageUp', vk: 33 },
  home: { key: 'Home', code: 'Home', vk: 36 },
  end: { key: 'End', code: 'End', vk: 35 },
  delete: { key: 'Delete', code: 'Delete', vk: 46 },
  del: { key: 'Delete', code: 'Delete', vk: 46 },
  insert: { key: 'Insert', code: 'Insert', vk: 45 },
  contextmenu: { key: 'ContextMenu', code: 'ContextMenu', vk: 93 },
  space: SPACE_KEY,
  spacebar: SPACE_KEY,
};

const US_SYMBOL_KEYS = Object.fromEntries([
  ['1', '!', 'Digit1', 49],
  ['2', '@', 'Digit2', 50],
  ['3', '#', 'Digit3', 51],
  ['4', '$', 'Digit4', 52],
  ['5', '%', 'Digit5', 53],
  ['6', '^', 'Digit6', 54],
  ['7', '&', 'Digit7', 55],
  ['8', '*', 'Digit8', 56],
  ['9', '(', 'Digit9', 57],
  ['0', ')', 'Digit0', 48],
  [';', ':', 'Semicolon', 186],
  ['=', '+', 'Equal', 187],
  [',', '<', 'Comma', 188],
  ['-', '_', 'Minus', 189],
  ['.', '>', 'Period', 190],
  ['/', '?', 'Slash', 191],
  ['`', '~', 'Backquote', 192],
  ['[', '{', 'BracketLeft', 219],
  ['\\', '|', 'Backslash', 220],
  [']', '}', 'BracketRight', 221],
  ["'", '"', 'Quote', 222],
].flatMap(([unshifted, shifted, code, vk]) => [
  [unshifted, { shifted, code, vk }],
  [shifted, { shifted, code, vk }],
]));

function namedKey(name) {
  if (name === ' ') return SPACE_KEY;
  const lower = String(name ?? '').toLowerCase().trim();
  return Object.hasOwn(NAMED_KEYS, lower) ? NAMED_KEYS[lower] : null;
}

export function isKnownKeyName(name) {
  return name.length === 1 || Boolean(namedKey(name));
}

export function splitKeyCombo(name) {
  const raw = String(name ?? '');
  if (raw.length <= 1 || !raw.includes('+')) return { key: raw, modifiers: [] };
  const plusKey = raw.endsWith('++');
  const parts = (plusKey ? raw.slice(0, -2) : raw).split('+');
  const key = plusKey ? '+' : parts.pop();
  return { key: key === ' ' ? key : key.trim(), modifiers: parts.map((part) => part.trim()) };
}

export function activationKeyName(name) {
  const key = namedKey(splitKeyCombo(name).key)?.key;
  return key === 'Enter' || key === ' ' ? key : '';
}

export function keyDescriptor(name, modifiers = 0) {
  const raw = String(name ?? '');
  const named = namedKey(raw);
  const shortcut = (modifiers & (1 | 2 | 4)) !== 0;
  if (named) {
    return {
      key: named.key, code: named.code, windowsVirtualKeyCode: named.vk,
      ...(named.isKeypad ? { isKeypad: true } : {}),
      text: shortcut ? undefined : named.text,
    };
  }
  if (raw.length === 1) {
    const upper = raw.toUpperCase();
    const shifted = (modifiers & 8) !== 0;
    let key = raw;
    let code = '';
    let vk = 0;
    if (/[a-z]/i.test(raw)) {
      code = `Key${upper}`;
      vk = upper.charCodeAt(0);
      if (shifted) key = upper;
    } else if (Object.hasOwn(US_SYMBOL_KEYS, raw)) {
      const symbol = US_SYMBOL_KEYS[raw];
      code = symbol.code;
      vk = symbol.vk;
      if (shifted) key = symbol.shifted;
    }
    return { key, code, windowsVirtualKeyCode: vk, text: shortcut ? undefined : key };
  }
  return { key: raw, code: raw, windowsVirtualKeyCode: 0, text: undefined };
}

export async function dispatchKeyPress(send, name, modifiers = 0) {
  const { key, code, windowsVirtualKeyCode, isKeypad, text } = keyDescriptor(name, modifiers);
  const base = { key, code, windowsVirtualKeyCode, modifiers, ...(isKeypad ? { isKeypad } : {}) };
  await send({ ...base, type: text ? 'keyDown' : 'rawKeyDown', ...(text ? { text } : {}) });
  await send({ ...base, type: 'keyUp' });
}
