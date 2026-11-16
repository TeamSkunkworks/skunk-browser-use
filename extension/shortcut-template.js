import { GOAL_CHAR_LIMIT } from './run-history.js';
import { t } from './i18n.js';

const PLACEHOLDER = /\{\{([^{}]*)\}\}/g;
const SECRET_BODY = /^\s*secret:/;

function isSecretBody(body) {
  return SECRET_BODY.test(body);
}

function splitPlaceholder(body) {
  const bar = body.indexOf('|');
  if (bar === -1) return { name: body.trim(), fallback: null };
  return { name: body.slice(0, bar).trim(), fallback: body.slice(bar + 1).trim() };
}

function placeholderLabel(name) {
  return `{{${name}}}`;
}

function suppliedValue(values, name) {
  if (!values || !Object.hasOwn(values, name)) return '';
  return String(values[name] ?? '').trim();
}

export function parseShortcutTemplate(template) {
  const slots = new Map();
  for (const [, body] of String(template ?? '').matchAll(PLACEHOLDER)) {
    if (isSecretBody(body)) continue;
    const { name, fallback } = splitPlaceholder(body);
    if (!name) return { slots: [], error: t('template.emptyName', { body: `{{${body}}}` }) };
    if (fallback === '') return { slots: [], error: t('template.emptyDefault', { body: `{{${body}}}` }) };
    const slot = slots.get(name) ?? { name, defaultValue: null };
    slot.defaultValue ??= fallback;
    slots.set(name, slot);
  }
  return { slots: [...slots.values()], error: null };
}

export function resolveShortcutPrompt(template, values = {}) {
  const text = String(template ?? '');
  const { slots, error } = parseShortcutTemplate(text);
  if (error) return { ok: false, error };
  if (slots.length === 0) return { ok: true, text };

  const missing = slots.filter((slot) => suppliedValue(values, slot.name) === '' && slot.defaultValue === null);
  if (missing.length > 0) {
    return { ok: false, error: t('template.valueRequired', { names: missing.map((slot) => placeholderLabel(slot.name)).join(', ') }) };
  }

  const filled = new Map(slots.map((slot) => [slot.name, suppliedValue(values, slot.name) || slot.defaultValue]));
  const rendered = text.replace(PLACEHOLDER, (match, body) => (isSecretBody(body) ? match : filled.get(splitPlaceholder(body).name)));
  if (rendered.length > GOAL_CHAR_LIMIT) {
    return { ok: false, error: t('template.tooLong', { limit: GOAL_CHAR_LIMIT }) };
  }
  return { ok: true, text: rendered };
}

export function shortcutPromptError(template, { scheduled = false } = {}) {
  const { slots, error } = parseShortcutTemplate(template);
  if (error) return error;
  if (!scheduled) return null;

  const withoutDefault = slots.filter((slot) => slot.defaultValue === null);
  if (withoutDefault.length > 0) {
    return t('template.scheduledNeedsDefault', { names: withoutDefault.map((slot) => placeholderLabel(slot.name)).join(', ') });
  }
  const resolved = resolveShortcutPrompt(template);
  return resolved.ok ? null : resolved.error;
}
