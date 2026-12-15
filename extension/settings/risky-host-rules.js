import { isValidSecretDomain } from './secret-values.js';
import { hostDisplayOf, normalizeHostname } from '../agent/risky-actions.js';

export const RISKY_HOST_RULES_KEY = 'riskyHostRules';
export const RISKY_HOST_RULES_MAX = 100;
export const RISKY_HOST_RULE_MODES = Object.freeze(['allow', 'block', 'confirm']);

const MODE_RANK = Object.freeze({ allow: 1, confirm: 2, block: 3 });
const ALLOW_COVERED_KINDS = new Set(['risky_click', 'payment_input', 'identity_input', 'press_enter', 'press_key', 'upload', 'dialog', 'drag']);

export function normalizeRiskyHost(raw) {
  const token = String(raw ?? '').trim().toLowerCase();
  if (!token || /[\s/:?#@*\\]/.test(token)) return '';
  let host;
  try {
    host = normalizeHostname(new URL(`https://${token}`).hostname);
  } catch {
    return '';
  }
  return isValidSecretDomain(host) ? host : '';
}

export function riskyHostRuleKey(rule) {
  return `${rule.host}|${rule.includeSubdomains ? 'subdomains' : 'exact'}`;
}

export function normalizeRiskyHostRules(entries) {
  if (!Array.isArray(entries)) return [];
  const rules = new Map();
  for (const entry of entries) {
    const host = normalizeRiskyHost(entry?.host);
    if (!host || !RISKY_HOST_RULE_MODES.includes(entry?.mode)) continue;
    const rule = { host, mode: entry.mode, includeSubdomains: entry.includeSubdomains === true };
    const key = riskyHostRuleKey(rule);
    rules.delete(key);
    rules.set(key, rule);
  }
  return [...rules.values()].slice(0, RISKY_HOST_RULES_MAX);
}

export function riskyHostnameOf(rawUrl) {
  try {
    const url = new URL(String(rawUrl ?? ''));
    return url.protocol === 'http:' || url.protocol === 'https:' ? normalizeHostname(url.hostname) : '';
  } catch {
    return '';
  }
}

function ruleMatchesHost(rule, hostname) {
  return hostname === rule.host || (rule.includeSubdomains && hostname.endsWith(`.${rule.host}`));
}

function strongerRule(current, candidate) {
  if (!candidate) return current;
  if (!current || MODE_RANK[candidate.mode] > MODE_RANK[current.mode]) return candidate;
  return current;
}

export function matchRiskyHostRule(rules, hostname) {
  if (!hostname) return null;
  return rules.reduce((strongest, rule) => (ruleMatchesHost(rule, hostname) ? strongerRule(strongest, rule) : strongest), null);
}

export function riskyDestinationRestriction(rules, destinationUrls) {
  const rule = destinationUrls.reduce((strongest, url) => strongerRule(strongest, matchRiskyHostRule(rules, riskyHostnameOf(url))), null);
  return rule?.mode === 'allow' ? null : rule;
}

export function riskyHostRuleForAction(rules, risky, pageUrl, destinationRestriction = null) {
  const hostnames = [riskyHostnameOf(pageUrl), risky.hostname];
  const pageRule = hostnames.reduce((strongest, hostname) => strongerRule(strongest, matchRiskyHostRule(rules, hostname)), null);
  return strongerRule(destinationRestriction, pageRule);
}

export function riskyHostBlocksRunStart(rules, tabUrl) {
  return tabUrl
    ? matchRiskyHostRule(rules, riskyHostnameOf(tabUrl))?.mode === 'block'
    : rules.some((rule) => rule.mode === 'block');
}

export function riskyAllowCoversAction(risky, pageUrl, crossOriginUrls = []) {
  return ALLOW_COVERED_KINDS.has(risky.kind)
    && Boolean(riskyHostnameOf(pageUrl))
    && risky.targetHost === hostDisplayOf(pageUrl)
    && crossOriginUrls.length === 0;
}
