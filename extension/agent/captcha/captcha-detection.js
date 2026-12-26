const GOOGLE_HOST = /(^|\.)google\.[a-z.]+$/;
const TEXT_CAPTCHA_PATTERN = /captcha|보안문자|자동입력\s*방지|verification\s*code|security\s*code|enter\s+the\s+(?:code|characters|letters|numbers|digits)\s+(?:shown|displayed|in\s+the\s+image)|표시된\s*(?:코드|문자|숫자)|코드를?\s*입력/i;
const HUMAN_LABEL_PATTERN = /not\s+a\s+robot|verify\s+(?:you\s+are|i\s+am)\s+human|로봇이\s*아닙|사람인지\s*확인/i;

export function captchaKindFromHostText(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (!host) return '';
  if (host === 'challenges.cloudflare.com' || host.endsWith('.turnstile.cloudflare.com')) return 'turnstile';
  if (host === 'hcaptcha.com' || host.endsWith('.hcaptcha.com')) return 'hcaptcha';
  if (host === 'recaptcha.net' || host.endsWith('.recaptcha.net')) return 'recaptcha';
  return '';
}

export function captchaKindFromUrlText(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || ''));
  } catch {
    return '';
  }
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname.toLowerCase();
  const hostKind = captchaKindFromHostText(host);
  if (hostKind === 'turnstile') {
    return path.includes('turnstile') || path.includes('/cdn-cgi/challenge-platform/') || host.includes('turnstile') ? 'turnstile' : '';
  }
  if (hostKind) return hostKind;
  if (GOOGLE_HOST.test(host) || host === 'gstatic.com' || host.endsWith('.gstatic.com')) {
    return path.includes('recaptcha') ? 'recaptcha' : '';
  }
  return '';
}

export function captchaKindOfUrl(rawUrl) {
  return captchaKindFromUrlText(rawUrl);
}

export function captchaKindOfHost(rawOriginOrHost) {
  const text = String(rawOriginOrHost || '').trim();
  if (!text) return '';
  try {
    return captchaKindFromHostText(new URL(text).hostname);
  } catch {
    return captchaKindFromHostText(text.split('/')[0].split(':')[0]);
  }
}

export function captchaKindFromTokenNameText(name) {
  const value = String(name || '').toLowerCase();
  if (value.includes('cf-turnstile') || value.includes('turnstile')) return 'turnstile';
  if (value.includes('h-captcha') || value.includes('hcaptcha')) return 'hcaptcha';
  if (value.includes('g-recaptcha') || value.includes('recaptcha')) return 'recaptcha';
  return '';
}

export function captchaKindOfTokenName(name) {
  return captchaKindFromTokenNameText(name);
}

function isVisibleElement(el) {
  if (!el || typeof el !== 'object') return false;
  if (typeof getComputedStyle === 'function') {
    const style = getComputedStyle(el);
    const opacity = style?.opacity === '' || style?.opacity == null ? 1 : Number(style.opacity);
    if (style && (style.display === 'none' || style.visibility === 'hidden' || opacity === 0)) return false;
  }
  if (typeof el.getBoundingClientRect === 'function') {
    const rect = el.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return false;
  }
  return true;
}

export function detectCaptchaWidgets() {
  const widgets = new Map();
  const ensure = (kind) => {
    if (!kind) return null;
    if (!widgets.has(kind)) {
      widgets.set(kind, { kind, hasToken: null, checkboxChecked: null, verifying: false, challengeVisible: false, seen: false });
    }
    return widgets.get(kind);
  };
  const docKind = captchaKindFromUrlText(location.href);
  for (const el of document.querySelectorAll('[name="g-recaptcha-response"], [name="h-captcha-response"], [name="cf-turnstile-response"]')) {
    const kind = captchaKindFromTokenNameText(el.getAttribute('name') || '');
    const entry = ensure(kind);
    if (!entry) continue;
    entry.seen = true;
    entry.hasToken = Boolean(String(el.value || '').trim()) || entry.hasToken === true;
  }
  for (const el of document.querySelectorAll('.g-recaptcha, .h-captcha, .cf-turnstile')) {
    const classes = String(el.className || '');
    const kind = classes.includes('cf-turnstile') ? 'turnstile' : classes.includes('h-captcha') ? 'hcaptcha' : classes.includes('g-recaptcha') ? 'recaptcha' : '';
    const entry = ensure(kind);
    if (entry) entry.seen = true;
  }
  for (const el of document.querySelectorAll('[data-sitekey]')) {
    let kind = '';
    const holder = typeof el.closest === 'function' ? el.closest('.g-recaptcha, .h-captcha, .cf-turnstile') : null;
    if (holder) {
      const classes = String(holder.className || '');
      kind = classes.includes('cf-turnstile') ? 'turnstile' : classes.includes('h-captcha') ? 'hcaptcha' : 'recaptcha';
    }
    if (!kind) {
      for (const script of document.querySelectorAll('script[src]')) {
        kind = captchaKindFromUrlText(script.src || script.getAttribute('src') || '');
        if (kind) break;
      }
    }
    const entry = ensure(kind);
    if (entry) entry.seen = true;
  }
  for (const el of document.querySelectorAll('iframe[src], frame[src]')) {
    const entry = ensure(captchaKindFromUrlText(el.src || el.getAttribute('src') || ''));
    if (entry) entry.seen = true;
  }
  for (const el of document.querySelectorAll('[role="checkbox"]')) {
    const label = String(el.getAttribute('aria-label') || el.textContent || '').slice(0, 160);
    if (!docKind && !HUMAN_LABEL_PATTERN.test(label)) continue;
    const entry = ensure(docKind || 'recaptcha');
    if (!entry) continue;
    entry.seen = true;
    const checked = el.getAttribute('aria-checked') === 'true';
    entry.checkboxChecked = entry.checkboxChecked === true || checked ? true : false;
  }
  if (docKind) {
    const entry = ensure(docKind);
    const path = String(location.pathname || '').toLowerCase();
    entry.verifying = [...document.querySelectorAll('.recaptcha-checkbox-spinner, [class*="recaptcha-checkbox-spinner"], .hcaptcha-spinner, .loading-spinner')].some(isVisibleElement);
    if (docKind === 'recaptcha') {
      entry.challengeVisible = path.includes('/bframe') || Boolean(document.querySelector('.rc-imageselect-tile, .rc-imageselect-payload, #rc-imagetile, [class*="rc-imageselect"]'));
    } else if (docKind === 'hcaptcha') {
      entry.challengeVisible = path.includes('challenge') || Boolean(document.querySelector('#challenge-container, [data-hcaptcha-challenge], .challenge-container'));
    }
    if (entry.challengeVisible) entry.seen = true;
  }
  return [...widgets.values()].map(({ seen, ...entry }) => ({ ...entry, seen: Boolean(seen) }));
}

export function captchaDetectionHelpersSource() {
  return [
    `const GOOGLE_HOST = ${GOOGLE_HOST};`,
    `const HUMAN_LABEL_PATTERN = ${HUMAN_LABEL_PATTERN};`,
    ...[
      captchaKindFromHostText,
      captchaKindFromUrlText,
      captchaKindFromTokenNameText,
      isVisibleElement,
      detectCaptchaWidgets,
    ].map((fn) => fn.toString()),
  ].join('\n');
}

const STATE_PRIORITY = ['challenge', 'solved', 'verifying', 'checkbox', 'input', 'pending', 'unknown'];

function elementKeyFields(el) {
  return [
    el?.name,
    el?.id,
    el?.placeholder,
    el?.ariaLabel,
    el?.title,
    el?.text,
    el?.context?.text,
  ].map((value) => String(value ?? '')).join(' ');
}

function captchaStateOf(entry) {
  if (entry.challengeVisible) return 'challenge';
  if (entry.hasToken || entry.checkboxChecked === true) return 'solved';
  if (entry.verifying) return 'verifying';
  if (entry.checkboxChecked === false) return 'checkbox';
  if (entry.kind === 'text') return 'input';
  if (entry.seen) return 'pending';
  return 'unknown';
}

export function summarizeCaptchas({ widgets = [], frameUrls = [], elements = [] } = {}) {
  const byKind = new Map();
  const ensure = (kind) => {
    if (!kind) return null;
    if (!byKind.has(kind)) {
      byKind.set(kind, {
        kind,
        hasToken: false,
        checkboxChecked: null,
        verifying: false,
        challengeVisible: false,
        seen: false,
        refs: [],
      });
    }
    return byKind.get(kind);
  };
  const addRef = (entry, ref) => {
    const value = Number(ref);
    if (entry && Number.isInteger(value) && value > 0 && !entry.refs.includes(value)) entry.refs.push(value);
  };
  for (const widget of Array.isArray(widgets) ? widgets : []) {
    const entry = ensure(widget?.kind);
    if (!entry) continue;
    if (widget.hasToken === true) entry.hasToken = true;
    if (widget.hasToken != null || widget.seen === true) entry.seen = true;
    if (widget.checkboxChecked === true) entry.checkboxChecked = true;
    else if (widget.checkboxChecked === false && entry.checkboxChecked !== true) entry.checkboxChecked = false;
    if (widget.verifying === true) entry.verifying = true;
    if (widget.challengeVisible === true) entry.challengeVisible = true;
  }
  for (const url of Array.isArray(frameUrls) ? frameUrls : []) {
    ensure(captchaKindOfUrl(url));
  }
  for (const el of Array.isArray(elements) ? elements : []) {
    if (!el || typeof el !== 'object') continue;
    const label = elementKeyFields(el);
    const providerKind = captchaKindOfHost(el.sourceOrigin) || el.captchaKind || '';
    const isCheckbox = el.role === 'checkbox' || el.type === 'checkbox';
    if (providerKind && providerKind !== 'text' && isCheckbox && (captchaKindOfHost(el.sourceOrigin) === providerKind || el.captchaKind === providerKind)) {
      const entry = ensure(providerKind);
      entry.seen = true;
      addRef(entry, el.ref);
      el.captchaKind = providerKind;
      const checked = el.checked === true || String(el.state || '').split(',').includes('checked');
      if (checked) entry.checkboxChecked = true;
      else if (entry.checkboxChecked !== true) entry.checkboxChecked = false;
      continue;
    }
    if (providerKind && isCheckbox && HUMAN_LABEL_PATTERN.test(label)) {
      const entry = ensure(providerKind);
      entry.seen = true;
      addRef(entry, el.ref);
      el.captchaKind = providerKind;
      const checked = el.checked === true || String(el.state || '').split(',').includes('checked');
      if (checked) entry.checkboxChecked = true;
      else if (entry.checkboxChecked !== true) entry.checkboxChecked = false;
      continue;
    }
    const tag = String(el.tag || '').toLowerCase();
    const type = String(el.type || '').toLowerCase();
    if (tag === 'input' && !['password', 'hidden', 'checkbox', 'radio', 'file', 'submit', 'button'].includes(type) && TEXT_CAPTCHA_PATTERN.test(label)) {
      const entry = ensure('text');
      entry.seen = true;
      addRef(entry, el.ref);
      el.captchaKind = 'text';
    }
  }
  return [...byKind.values()]
    .map((entry) => ({
      kind: entry.kind,
      state: captchaStateOf(entry),
      hasToken: Boolean(entry.hasToken),
      ref: entry.refs[0] ?? null,
      refs: [...entry.refs].sort((a, b) => a - b),
    }))
    .sort((a, b) => STATE_PRIORITY.indexOf(a.state) - STATE_PRIORITY.indexOf(b.state) || String(a.kind).localeCompare(String(b.kind)));
}

export function manualCaptchaOf(captchas) {
  if (!Array.isArray(captchas)) return null;
  return captchas.find((entry) => entry?.state === 'challenge') || null;
}

export function needsManualCaptcha(captchas) {
  return Boolean(manualCaptchaOf(captchas));
}

export function captchaSignature(captchas) {
  if (!Array.isArray(captchas) || !captchas.length) return '';
  return captchas
    .map((entry) => [entry.kind || '', entry.state || '', (entry.refs || []).join(','), entry.hasToken ? 1 : 0].join(':'))
    .join(';');
}

export function formatCaptchaLines(captchas, { interactive = true } = {}) {
  if (!Array.isArray(captchas) || !captchas.length) return [];
  const lines = [];
  for (const entry of captchas) {
    if (!entry || typeof entry !== 'object' || !entry.kind) continue;
    const refNote = entry.ref != null ? ` ref ${entry.ref}` : '';
    switch (entry.state) {
      case 'solved':
        lines.push(`${entry.kind} captcha solved${entry.hasToken ? ' (token ready)' : ''}.`);
        break;
      case 'checkbox':
        lines.push(entry.ref != null
          ? `${entry.kind} captcha checkbox is not verified yet (ref ${entry.ref}). Click ref ${entry.ref} once, then wait for the next observation before submitting.`
          : `${entry.kind} captcha checkbox is present but no clickable ref was read. Click the visible checkbox with click_at from a screenshot when one is attached, then wait for the next observation.`);
        break;
      case 'verifying':
        lines.push(`${entry.kind} captcha verification is in progress. Wait for the next observation; do not click or submit yet.`);
        break;
      case 'challenge':
        lines.push(`${entry.kind} captcha challenge is showing and needs a person to complete it in the page${interactive ? '' : ' before the goal can continue'}.`);
        break;
      case 'pending':
        lines.push(`${entry.kind} captcha token is not ready yet (invisible or managed check). Wait briefly and check again before submitting; do not submit repeatedly.`);
        break;
      case 'input':
        lines.push(`text captcha input${refNote} needs the code shown on the page.`);
        break;
      default:
        lines.push(`${entry.kind} captcha widget frame is present but its state could not be read. If a checkbox is visible in a screenshot, click it with click_at and then wait; otherwise wait and re-observe.`);
        break;
    }
  }
  return lines;
}
