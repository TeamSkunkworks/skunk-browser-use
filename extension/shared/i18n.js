import { messages as panelMessages } from '../locales/panel.js';
import { messages as moduleMessages } from '../locales/modules.js';

const DEFAULT_LOCALE = 'ko';
export const LOCALE_PREFERENCES = Object.freeze(['system', 'ko', 'en']);
const SUPPORTED_LOCALES = Object.freeze(['ko', 'en']);

const catalog = {
  ko: { ...panelMessages.ko, ...moduleMessages.ko },
  en: { ...panelMessages.en, ...moduleMessages.en },
};

let currentLocale = DEFAULT_LOCALE;
const listeners = new Set();

export function normalizeLocalePreference(value) {
  return LOCALE_PREFERENCES.includes(value) ? value : 'system';
}

export function resolveLocale(preference, uiLanguage) {
  const pref = normalizeLocalePreference(preference);
  if (pref !== 'system') return pref;
  return /^en(?:[-_]|$)/i.test(String(uiLanguage || '')) ? 'en' : DEFAULT_LOCALE;
}

export function normalizeLocale(locale) {
  return SUPPORTED_LOCALES.includes(locale) ? locale : DEFAULT_LOCALE;
}

export function getLocale() {
  return currentLocale;
}

export function setLocale(locale) {
  const next = normalizeLocale(locale);
  if (next === currentLocale) return false;
  currentLocale = next;
  for (const listener of listeners) listener(next);
  return true;
}

export function onLocaleChange(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function numberLocale() {
  return currentLocale === 'en' ? 'en-US' : 'ko-KR';
}

export function tForLocale(locale, key, params) {
  const resolved = normalizeLocale(locale);
  const template = catalog[resolved][key] ?? catalog[DEFAULT_LOCALE][key] ?? key;
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match));
}

export function withLocale(locale, fn) {
  const previous = currentLocale;
  currentLocale = normalizeLocale(locale);
  try {
    return fn();
  } finally {
    currentLocale = previous;
  }
}

export function t(key, params) {
  return tForLocale(currentLocale, key, params);
}

const ATTRIBUTE_BINDINGS = [
  ['data-i18n-title', 'title'],
  ['data-i18n-aria-label', 'aria-label'],
  ['data-i18n-placeholder', 'placeholder'],
  ['data-i18n-alt', 'alt'],
  ['data-i18n-prompt', 'data-prompt'],
];

export function applyTranslations(root = document) {
  for (const node of root.querySelectorAll('[data-i18n]')) {
    node.textContent = t(node.getAttribute('data-i18n'));
  }
  for (const node of root.querySelectorAll('[data-i18n-html]')) {
    node.innerHTML = t(node.getAttribute('data-i18n-html'));
  }
  for (const [dataAttr, attr] of ATTRIBUTE_BINDINGS) {
    for (const node of root.querySelectorAll(`[${dataAttr}]`)) {
      node.setAttribute(attr, t(node.getAttribute(dataAttr)));
    }
  }
  if (root === document) document.documentElement.lang = currentLocale;
}
