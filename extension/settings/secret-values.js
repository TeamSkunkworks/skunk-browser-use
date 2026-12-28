const SECRET_REFERENCE = /\{\{secret:([^{}]+)\}\}/g;
export const SECRET_VALUE_MIN_LENGTH = 3;

export function isUsableSecretValue(value) {
  return typeof value === 'string' && value.trim().length >= SECRET_VALUE_MIN_LENGTH;
}

export function containsSecretValueReference(value) {
  return value.search(SECRET_REFERENCE) !== -1;
}

export function isValidSecretDomain(domain) {
  if (typeof domain !== 'string' || !/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(domain)) return false;
  try {
    return new URL(`https://${domain}`).hostname === domain;
  } catch {
    return false;
  }
}

export function normalizeSecretValues(entries) {
  if (!Array.isArray(entries)) return [];
  const names = new Set();
  return entries.flatMap((entry) => {
    const name = typeof entry?.name === 'string' ? entry.name.trim() : '';
    const value = typeof entry?.value === 'string' ? entry.value : '';
    if (!name || /[{}\r\n]/.test(name) || !isUsableSecretValue(value) || names.has(name)) return [];
    const input = entry.domains ?? [];
    if (!Array.isArray(input) && typeof input !== 'string') return [];
    const domains = (Array.isArray(input) ? input : input.split(/[,\s]+/)).filter(Boolean).map((domain) => String(domain).trim().toLowerCase());
    if (domains.some((domain) => !isValidSecretDomain(domain))) return [];
    names.add(name);
    return [{ name, value, domains: [...new Set(domains)] }];
  });
}

export function isSecretAllowedForUrl(domains, url) {
  if (typeof url !== 'string' || !url) return false;
  let target;
  try {
    target = new URL(url);
  } catch {
    return false;
  }
  return ['http:', 'https:'].includes(target.protocol) && (!domains?.length || domains.includes(target.hostname));
}

export function createSecretVault(input) {
  const entries = normalizeSecretValues(input);
  const byName = new Map(entries.map((entry) => [entry.name, entry]));
  const byValue = [...entries].sort((left, right) => right.value.length - left.value.length);
  const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const references = new Map();
  for (const entry of byValue) {
    const reference = `{{secret:${entry.name}}}`;
    for (const form of [entry.value, JSON.stringify(entry.value).slice(1, -1)]) {
      if (!references.has(form)) references.set(form, reference);
    }
  }
  const forms = [...references.keys()].sort((left, right) => right.length - left.length);
  const ordinary = forms.filter((form) => !containsSecretValueReference(form));
  const collisions = forms.filter(containsSecretValueReference);
  const values = ordinary.length ? new RegExp(ordinary.map(escape).join('|'), 'g') : null;
  const registeredReferences = Array.from(byName.keys(), (name) => escape(`{{secret:${name}}}`));
  const protectedParts = new RegExp(`(${[...collisions.map(escape), ...registeredReferences].join('|')})`, 'g');
  const maskedReference = (reference) => references.has(reference) ? '…' : reference;
  function maskText(text, replacement) {
    if (!forms.length) return text;
    return text.split(protectedParts).map((part, index) => {
      if (index % 2) {
        const reference = references.get(part);
        return reference ? replacement(reference, part) : part;
      }
      return values ? part.replace(values, (match) => replacement(references.get(match), match)) : part;
    }).join('');
  }
  function containsValue(value) {
    if (typeof value === 'string') return forms.some((form) => value.includes(form));
    if (Array.isArray(value)) return value.some(containsValue);
    if (value && typeof value === 'object') {
      return Object.entries(value).some(([key, item]) => containsValue(key) || containsValue(item));
    }
    return false;
  }
  function redact(value) {
    if (!forms.length) return value;
    if (typeof value === 'string') return maskText(value, maskedReference);
    if (Array.isArray(value)) return value.map(redact);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [redact(key), redact(item)]));
    return value;
  }
  function redactChunk(text, continued, truncated) {
    let start = 0;
    let end = text.length;
    for (const form of forms) {
      if (continued && truncated && form.includes(text)) return '…';
      const max = Math.min(text.length, form.length - 1);
      if (continued) {
        for (let size = max; size > start; size--) {
          if (text.startsWith(form.slice(-size))) {
            start = size;
            break;
          }
        }
      }
      if (truncated) {
        for (let size = max; size > text.length - end; size--) {
          if (text.endsWith(form.slice(0, size))) {
            end = text.length - size;
            break;
          }
        }
      }
    }
    if (!start && end === text.length) return redact(text);
    if (start >= end) return '…';

    let offset = 0;
    const visible = (part, at) => part.slice(
      Math.max(0, start - at),
      Math.max(0, end - at),
    );
    const body = text.split(protectedParts).map((part, index) => {
      const at = offset;
      offset += part.length;
      if (index % 2) {
        const reference = references.get(part);
        if (reference && at < end && offset > start) return maskedReference(reference);
        return visible(part, at);
      }
      if (!values) return visible(part, at);
      let from = 0;
      let masked = '';
      for (const match of part.matchAll(values)) {
        masked += visible(part.slice(from, match.index), at + from);
        from = match.index + match[0].length;
        if (at + match.index < end && at + from > start) masked += maskedReference(references.get(match[0]));
      }
      return masked + visible(part.slice(from), at + from);
    }).join('');
    return `${start ? '…' : ''}${body}${end < text.length ? '…' : ''}`;
  }
  function resolve(text, url) {
    if (typeof text !== 'string') return text;
    const redacted = maskText(text, (reference, match) => {
      if (reference !== match && match.startsWith('{{secret:') && match.endsWith('}}') && byName.has(match.slice(9, -2))) {
        throw new Error('secret_not_found');
      }
      return reference;
    });
    if (redacted.replace(SECRET_REFERENCE, '').includes('{{secret:')) throw new Error('secret_not_found');
    return redacted.replace(SECRET_REFERENCE, (_, name) => {
      const entry = byName.get(name);
      if (!entry) throw new Error('secret_not_found');
      if (!isSecretAllowedForUrl(entry.domains, url)) throw new Error('secret_domain_not_allowed');
      return entry.value;
    });
  }
  return { entries, containsValue, redact, redactChunk, resolve };
}
