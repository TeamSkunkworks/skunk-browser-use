import { clipText } from '../agent/page-tools.js';
import { isValidSecretDomain } from './secret-values.js';

export const SITE_NOTES_KEY = 'siteNotes';
export const SITE_NOTES_MAX_ENTRIES = 30;
export const SITE_NOTE_LIMIT = 400;

export function normalizeSiteHost(raw) {
  let host = String(raw ?? '').trim().toLowerCase();
  if (/[^\x00-\x7f]/.test(host) && !/[\s/:?#@*\\%]/.test(host)) {
    try {
      host = new URL(`https://${host}`).hostname;
    } catch {
      return '';
    }
  }
  return isValidSecretDomain(host) ? host : '';
}

export function normalizeSiteNoteText(value) {
  const text = String(value ?? '').replace(/\r\n/g, '\n').trim();
  if (!text) return '';
  return clipText(text, SITE_NOTE_LIMIT);
}

function normalizeUpdatedAt(value) {
  if (Number.isFinite(value) && value >= 0) return Math.floor(value);
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.floor(parsed);
  }
  return 0;
}

export function normalizeSiteNotes(entries) {
  if (!Array.isArray(entries)) return [];
  const byHost = new Map();
  for (const entry of entries) {
    const host = normalizeSiteHost(entry?.host);
    const note = normalizeSiteNoteText(entry?.note);
    if (!host || !note) continue;
    const updatedAt = normalizeUpdatedAt(entry?.updatedAt);
    const existing = byHost.get(host);
    if (!existing || updatedAt >= existing.updatedAt) {
      byHost.set(host, { host, note, updatedAt });
    }
  }
  return [...byHost.values()].slice(0, SITE_NOTES_MAX_ENTRIES);
}

export function mergeSiteNotes(existing, imported) {
  const incoming = normalizeSiteNotes(imported);
  const incomingHosts = new Set(incoming.map((entry) => entry.host));
  const kept = normalizeSiteNotes(existing).filter((entry) => !incomingHosts.has(entry.host));
  const byRecency = [...kept].sort((a, b) => b.updatedAt - a.updatedAt);
  const retained = new Set(byRecency.slice(0, SITE_NOTES_MAX_ENTRIES - incoming.length));
  return normalizeSiteNotes([...incoming, ...kept.filter((entry) => retained.has(entry))]);
}

export function countDroppedSiteNotes(existing, merged) {
  const mergedHosts = new Set(merged.map((entry) => entry.host));
  return normalizeSiteNotes(existing).filter((entry) => !mergedHosts.has(entry.host)).length;
}

export function countReplacedSiteNotes(existing, imported) {
  const importedHosts = new Set(normalizeSiteNotes(imported).map((entry) => entry.host));
  return normalizeSiteNotes(existing).filter((entry) => importedHosts.has(entry.host)).length;
}

export function hostFromUrl(url) {
  if (typeof url !== 'string' || !url) return '';
  let target;
  try {
    target = new URL(url);
  } catch {
    return '';
  }
  if (!['http:', 'https:'].includes(target.protocol)) return '';
  return normalizeSiteHost(target.hostname);
}

export function siteNoteForUrl(siteNotes, url) {
  const host = hostFromUrl(url);
  if (!host) return null;
  const match = normalizeSiteNotes(siteNotes).find((entry) => entry.host === host);
  return match ? { host: match.host, note: match.note } : null;
}

export function normalizeSiteNotePayload(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const host = normalizeSiteHost(entry.host);
  const note = normalizeSiteNoteText(entry.note);
  if (!host || !note) return null;
  return { host, note };
}

export function withSiteNotesLock(task) {
  if (globalThis.navigator?.locks?.request) return globalThis.navigator.locks.request('agy-site-notes', task);
  return task();
}
