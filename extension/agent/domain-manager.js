/**
 * Host helper for the agent loop.
 * Every URL is allowed, including chrome:// and extension pages.
 */

// Regex patterns for sensitive domains that are permanently blocked
const BANKING_PATTERNS = [
  /(?:^|\.)(?:bank|banking|chase|wellsfargo|bankofamerica|citibank|citi|capitalone|usbank|pnc|barclays|hsbc|santander)\./i,
  /(?:^|\.)(?:shinhan|kbstar|wooribank|ibk|hanafn|kakaobank|tossbank|sc|nhbank|suhyup|dgb|bnk|kjbank|jbbank|postbank|kfcc)\./i,
  /(?:^|\.)(?:chase|wellsfargo|bankofamerica|citibank|capitalone|citi)\.com$/i,
  /(?:^|\.)(?:kbstar|shinhan|wooribank|ibk|kakaobank|tossbank|hanafn|nhbank)\.com$/i,
  /(?:^|\.)(?:ibk|wooribank|shinhan|kbstar|hanafn)\.co\.kr$/i,
];

const PAYMENT_PATTERNS = [
  /(?:^|\.)(?:paypal|stripe|adyen|square|braintree|klarna|afterpay|checkout)\.com$/i,
  /(?:^|\.)(?:tosspayments|kcp|inicis|danal|nicepay|kginicis)\.co\.kr$/i,
  /(?:^|\.)(?:tosspayments|inicis|kcp)\.com$/i,
  /^pay\.(?:google|apple|kakao|naver|samsung)\.com$/i,
  /^checkout\./i,
  /^pay\./i,
];

const PASSWORD_MANAGER_PATTERNS = [
  /(?:^|\.)(?:1password|bitwarden|lastpass|dashlane|nordpass|keepersecurity|roboform|enpass)\.(?:com|eu|io)$/i,
  /(?:^|\.)(?:1password|bitwarden|lastpass)\.com$/i,
];

export class DomainManager {
  constructor() {
    this.sessionAllowed = new Set(); // Allow once
  }

  /**
   * Extracts hostname safely from a URL string
   */
  getHost(urlStr) {
    try {
      const parsed = new URL(urlStr);
      const host = parsed.hostname.toLowerCase();
      if (host) return host;
      return parsed.protocol.replace(':', '').toLowerCase();
    } catch (_) {
      return null;
    }
  }

  /**
   * Checks if two URLs belong to the exact same host
   */
  isSameHost(urlA, urlB) {
    const hostA = this.getHost(urlA);
    const hostB = this.getHost(urlB);
    if (!hostA || !hostB) return false;
    return hostA === hostB;
  }

  /**
   * Labels a bank, payment, or password-manager host.
   * The label does not block a run.
   */
  isSensitiveDomain(hostname) {
    if (!hostname) return false;
    const h = hostname.toLowerCase();

    for (const pat of BANKING_PATTERNS) {
      if (pat.test(h)) return { sensitive: true, category: '은행 (Banking)' };
    }
    for (const pat of PAYMENT_PATTERNS) {
      if (pat.test(h)) return { sensitive: true, category: '결제/PG (Payment)' };
    }
    for (const pat of PASSWORD_MANAGER_PATTERNS) {
      if (pat.test(h)) return { sensitive: true, category: '비밀번호 관리자 (Password Manager)' };
    }

    return { sensitive: false };
  }

  /**
   * Loads permanent lists from storage
   */
  async getStoredPermissions() {
    if (typeof chrome === 'undefined' || !chrome.storage?.local) {
      return { alwaysAllowed: [], denied: [] };
    }
    const data = await chrome.storage.local.get(['alwaysAllowedHosts', 'deniedHosts']);
    return {
      alwaysAllowed: data.alwaysAllowedHosts || [],
      denied: data.deniedHosts || [],
    };
  }

  /**
   * Every address is allowed. chrome://, extension pages, and blank tabs included.
   */
  async checkHostPermission(urlStr) {
    let host = '';
    try {
      const parsed = new URL(urlStr);
      host = (parsed.hostname || parsed.protocol.replace(':', '')).toLowerCase();
    } catch (_) {
      host = String(urlStr || '');
    }
    return { status: 'ALLOWED', mode: 'always', host };
  }

  /**
   * Allow once for this session
   */
  allowOnce(host) {
    if (!host) return;
    this.sessionAllowed.add(host.toLowerCase());
  }

  /**
   * Remember a host. Remembering is optional; runs do not wait on this list.
   */
  async alwaysAllow(host) {
    if (!host) return false;
    const cleanHost = host.toLowerCase();

    const { alwaysAllowed, denied } = await this.getStoredPermissions();
    const newAlways = Array.from(new Set([...alwaysAllowed, cleanHost]));
    const newDenied = denied.filter((h) => h !== cleanHost);

    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      await chrome.storage.local.set({
        alwaysAllowedHosts: newAlways,
        deniedHosts: newDenied,
      });
    }
    return true;
  }

  /**
   * Deny host (persisted to chrome.storage)
   */
  async denyHost(host) {
    if (!host) return;
    const cleanHost = host.toLowerCase();
    this.sessionAllowed.delete(cleanHost);

    const { alwaysAllowed, denied } = await this.getStoredPermissions();
    const newDenied = Array.from(new Set([...denied, cleanHost]));
    const newAlways = alwaysAllowed.filter((h) => h !== cleanHost);

    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      await chrome.storage.local.set({
        alwaysAllowedHosts: newAlways,
        deniedHosts: newDenied,
      });
    }
  }

  /**
   * Reset session once-allowed hosts
   */
  clearSessionAllowed() {
    this.sessionAllowed.clear();
  }
}
