export function isAbsolutePath(file) {
  const value = normalizeUploadPath(file);
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\') || value.startsWith('/');
}

export function normalizeUploadPath(file) {
  let value = String(file || '').trim();
  while (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.endsWith(value[0])) {
    value = value.slice(1, -1).trim();
  }
  return value;
}

const UPLOAD_MIME_BY_EXTENSION = {
  pdf: ['application/pdf'],
  txt: ['text/plain'],
  csv: ['text/csv', 'application/vnd.ms-excel'],
  html: ['text/html'],
  htm: ['text/html'],
  css: ['text/css'],
  js: ['text/javascript'],
  json: ['application/json'],
  xml: ['application/xml'],
  zip: ['application/zip'],
  doc: ['application/msword'],
  docx: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  xls: ['application/vnd.ms-excel'],
  xlsx: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ppt: ['application/vnd.ms-powerpoint'],
  pptx: ['application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  png: ['image/png'],
  jpg: ['image/jpeg'],
  jpeg: ['image/jpeg'],
  gif: ['image/gif'],
  webp: ['image/webp'],
  bmp: ['image/bmp'],
  svg: ['image/svg+xml'],
  mp3: ['audio/mpeg'],
  wav: ['audio/wav'],
  ogg: ['audio/ogg', 'video/ogg', 'application/ogg'],
  mp4: ['video/mp4', 'audio/mp4', 'application/mp4'],
  webm: ['video/webm', 'audio/webm'],
  mov: ['video/quicktime'],
};

export function uploadAcceptTokens(accept) {
  return String(accept || '')
    .split(',')
    .map((token) => token.trim().toLowerCase())
    .filter((token) => /^\.[^\s/]+$/.test(token) || /^[^\s/*]+\/(\*|[^\s/*]+)$/.test(token) || token === '*/*');
}

export function findUploadAcceptMismatch(files, accept) {
  const tokens = uploadAcceptTokens(accept);
  if (!tokens.length || tokens.includes('*/*')) return '';
  for (const rawFile of files) {
    const file = normalizeUploadPath(rawFile);
    const name = (file.split(/[\\/]/).pop() || '').toLowerCase();
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 ? name.slice(dot + 1) : '';
    const mimes = Object.hasOwn(UPLOAD_MIME_BY_EXTENSION, ext) ? UPLOAD_MIME_BY_EXTENSION[ext] : undefined;
    let matched = false;
    let undecidable = false;
    for (const token of tokens) {
      if (token.startsWith('.')) {
        if (name.endsWith(token)) matched = true;
      } else if (token.endsWith('/*')) {
        if (!mimes) undecidable = true;
        else if (mimes.some((mime) => mime.startsWith(token.slice(0, -1)))) matched = true;
      } else if (token.includes('/')) {
        if (!mimes) undecidable = true;
        else if (mimes.includes(token)) matched = true;
      }
    }
    if (!matched && !undecidable) return file;
  }
  return '';
}

function isWindowsRuntime() {
  const nav = globalThis.navigator;
  if (nav) {
    const platform = String(nav.userAgentData?.platform || nav.platform || '');
    if (platform) return /^win/i.test(platform);
    const ua = String(nav.userAgent || '');
    if (ua && !ua.startsWith('Node.js/')) return /windows/i.test(ua);
  }
  const proc = globalThis.process;
  if (proc?.platform) return proc.platform === 'win32';
  return false;
}

function isWindowsPath(p, { windowsRuntime = isWindowsRuntime() } = {}) {
  return /^[a-zA-Z]:[\\/]/.test(p)
    || p.startsWith('\\\\')
    || (windowsRuntime && p.startsWith('//'));
}

function normalizePathForCheck(p, windows = isWindowsPath(String(p || '').trim())) {
  const value = String(p || '').trim();
  return windows ? value.replace(/\\/g, '/') : value;
}

const PATH_WORD_CHAR = /[\p{L}\p{N}_~@%+\-]/u;
const PATH_SENTENCE_END_AFTER_DOTS = /^\.+(?:\s|$|[)\]"'”’,;:!?])/;
const KOREAN_PARTICLE_END = /^(?:[\s,;:!?)\]"'”’]|$)/;
const KOREAN_PARTICLE_AT_START = /^(?:으로는|에서는|에게는|한테는|부터는|까지는|하고|이나|이랑|에는|로는|만을|라도|으로|에서|에게|한테|부터|까지|처럼|보다|랑|나|를|을|은|는|이|가|와|과|도|로|에|의|만)/u;

function hasKoreanParticleAtStart(text) {
  const particle = KOREAN_PARTICLE_AT_START.exec(text)?.[0];
  if (!particle) return false;
  const tail = text.slice(particle.length);
  return tail[0] === '.' ? PATH_SENTENCE_END_AFTER_DOTS.test(tail) : KOREAN_PARTICLE_END.test(tail);
}

function pathContinuesBefore(text, index) {
  const ch = text[index - 1];
  if (!ch) return false;
  if (ch === '/' || ch === '\\' || ch === '.') return true;
  if (ch === ':') {
    const prefix = text.slice(0, index);
    return /(?:^|[^a-z0-9])[a-z]:$/i.test(prefix)
      || (text.startsWith('//', index) && /[a-z][a-z0-9+.-]*:$/i.test(prefix))
      || (text.startsWith('/', index) && /(?:^|[^a-z0-9+.-])file:$/i.test(prefix));
  }
  return PATH_WORD_CHAR.test(ch);
}

function pathContinuesAfter(text, index) {
  if (index >= text.length) return false;
  const ch = text[index];
  if (ch === '/' || ch === '\\') return true;
  const rest = text.slice(index);
  if (ch === '.') return !PATH_SENTENCE_END_AFTER_DOTS.test(rest);
  if (!PATH_WORD_CHAR.test(ch)) return false;
  return !hasKoreanParticleAtStart(rest);
}

function contextMentionsPath(normContext, normFile, windows = false) {
  const haystack = windows ? normContext.toLowerCase() : normContext;
  const needle = windows ? normFile.toLowerCase() : normFile;
  let from = 0;
  while (from < haystack.length) {
    const index = haystack.indexOf(needle, from);
    if (index < 0) return false;
    if (!pathContinuesBefore(normContext, index) && !pathContinuesAfter(normContext, index + needle.length)) return true;
    from = index + 1;
  }
  return false;
}

export function isUploadPathAllowed(filePath, { allowedContext = '', windowsRuntime } = {}) {
  const rawFile = normalizeUploadPath(filePath);
  const windows = isWindowsPath(rawFile, windowsRuntime === undefined ? undefined : { windowsRuntime });
  const normFile = normalizePathForCheck(rawFile, windows);
  if (!normFile) return false;
  if (allowedContext) {
    const normContext = normalizePathForCheck(allowedContext, windows);
    if (contextMentionsPath(normContext, normFile, windows)) return true;
  }
  return false;
}

export function storedSecretScrubber(secretEntries, boundShortValues = true, digitRunShort = false) {
  if (!Array.isArray(secretEntries) || !secretEntries.length) return (text) => text;
  const values = new Set(
    secretEntries
      .map((entry) => (typeof entry === 'string' ? entry : entry?.value))
      .filter((val) => typeof val === 'string' && val.length > 0),
  );
  if (!values.size) return (text) => text;
  const maskPrefix = /^\(filled, \d+ chars\)/;
  const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const wordChar = (char) => Boolean(char) && /[\p{L}\p{M}\p{N}_]/u.test(char);
  const tokenSecrets = [];
  const alternatives = [];
  const fieldLiterals = [];
  for (const value of [...values].sort((a, b) => b.length - a.length)) {
    const literal = escape(value);
    if (boundShortValues && maskPrefix.test(value)) {
      tokenSecrets.push(literal);
      continue;
    }
    fieldLiterals.push(literal);
    if (!boundShortValues || value.length >= 8) {
      alternatives.push(literal);
      continue;
    }
    if (digitRunShort && /^\p{Nd}+$/u.test(value)) {
      alternatives.push(`(?<!\\p{Nd})${literal}(?!\\p{Nd})`);
      continue;
    }
    const chars = [...value];
    const left = wordChar(chars[0]) ? '(?<![\\p{L}\\p{M}\\p{N}_])' : '';
    const right = wordChar(chars.at(-1)) ? '(?![\\p{L}\\p{M}\\p{N}_])' : '';
    alternatives.push(`${left}${literal}${right}`);
  }
  const maskGroup = boundShortValues ? [`(${maskPrefix.source.slice(1)})`] : [];
  const pattern = new RegExp([...tokenSecrets, ...maskGroup, ...alternatives].join('|'), 'gu');
  const fieldPattern = new RegExp([...tokenSecrets, ...maskGroup, ...fieldLiterals].join('|'), 'gu');
  const hasStoredValue = (text, minLength = 1) => {
    for (const value of values) {
      if (value.length >= minLength && text.includes(value)) return true;
    }
    return false;
  };
  const hiddenMask = boundShortValues && hasStoredValue('•••') ? '' : '•••';
  const apply = (active) => (text, { generatedMask = false } = {}) => typeof text === 'string'
    ? text.replace(active, (match, existingMask) => {
      if (boundShortValues && existingMask) return hasStoredValue(match, generatedMask && match === text ? 2 : 1) ? hiddenMask : match;
      let length = String(match.length);
      while (boundShortValues && values.has(`(filled, ${length} chars)`)) length = `0${length}`;
      const mask = `(filled, ${length} chars)`;
      return boundShortValues && hasStoredValue(mask) ? hiddenMask : mask;
    })
    : text;
  const scrubBounded = apply(pattern);
  const scrubField = apply(fieldPattern);
  return (text, options = {}) => (options.fieldValue ? scrubField : scrubBounded)(text, options);
}

export function scrubSecretText(text, secretEntries = [], options = {}) {
  return storedSecretScrubber(secretEntries, true, true)(text, options);
}

export function scrubSnapshotOutput(snapshot, secretEntries = [], isolated = false) {
  if (!snapshot || typeof snapshot !== 'object' || !Array.isArray(secretEntries) || !secretEntries.length) return snapshot;
  const scrub = storedSecretScrubber(secretEntries);
  const scrubContext = (context) => {
    if (typeof context === 'string') return scrub(context);
    if (context && typeof context === 'object' && typeof context.text === 'string') {
      const scrubbed = { ...context, text: scrub(context.text) };
      for (const key of ['head', 'tail', 'idText']) {
        if (typeof context[key] === 'string' && scrub(context[key]) !== context[key]) delete scrubbed[key];
      }
      return scrubbed;
    }
    return context;
  };
  const interactiveElements = Array.isArray(snapshot.interactiveElements)
    ? snapshot.interactiveElements.map((item) => {
      if (!item || typeof item !== 'object') return item;
      const isolatedField = isolated && (item.tag === 'input' || item.tag === 'textarea');
      const editableField = item.tag === 'input'
        || item.tag === 'textarea'
        || item.role === 'textbox'
        || item.role === 'searchbox';
      const { isSecret, isPassword, isPayment, isIdentity } = item.flags || {};
      const generatedMask = isolatedField && Boolean(isSecret || isPassword || isPayment || isIdentity);
      const scrubField = (text, asValue) => scrub(text, { generatedMask, fieldValue: asValue });
      return {
        ...item,
        ...(typeof item.text === 'string' ? { text: scrubField(item.text, editableField) } : {}),
        ...(typeof item.value === 'string' ? { value: scrubField(item.value, true) } : {}),
        ...(typeof item.ariaLabel === 'string' ? { ariaLabel: scrub(item.ariaLabel) } : {}),
        ...(typeof item.placeholder === 'string' ? { placeholder: scrub(item.placeholder) } : {}),
        ...(typeof item.title === 'string' ? { title: scrub(item.title) } : {}),
        ...(typeof item.alt === 'string' ? { alt: scrub(item.alt) } : {}),
        ...(typeof item.iconAlt === 'string' ? { iconAlt: scrub(item.iconAlt) } : {}),
        ...(item.context !== undefined ? { context: scrubContext(item.context) } : {}),
        ...(Array.isArray(item.options) ? { options: item.options.map((opt) => (typeof opt === 'string' ? scrub(opt) : opt)) } : {}),
      };
    })
    : snapshot.interactiveElements;
  return {
    ...snapshot,
    ...(typeof snapshot.title === 'string' ? { title: scrub(snapshot.title) } : {}),
    ...(typeof snapshot.visibleText === 'string' ? { visibleText: scrub(snapshot.visibleText) } : {}),
    ...(typeof snapshot.overflowNote === 'string' ? { overflowNote: scrub(snapshot.overflowNote) } : {}),
    interactiveElements,
  };
}
