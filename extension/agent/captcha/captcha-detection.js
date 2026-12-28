const GOOGLE_HOST = /(^|\.)google\.(?:com|cn)$/;
const TEXT_CAPTCHA_PATTERN = /captcha|보안문자|자동입력\s*방지|enter\s+the\s+(?:code|characters|letters|numbers|digits)\s+(?:shown|displayed|in\s+the\s+image)|표시된\s*(?:코드|문자|숫자)/i;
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
    if (style && (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || opacity === 0)) return false;
  }
  if (typeof el.getBoundingClientRect === 'function') {
    const rect = el.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return false;
  }
  if (typeof el.checkVisibility === 'function' && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) {
    return false;
  }
  return true;
}

function isSubmitTriggerElement(el) {
  if (!el || typeof el !== 'object') return false;
  const tag = String(el.tagName || el.tag || '').toLowerCase();
  const type = String(el.type || (typeof el.getAttribute === 'function' ? el.getAttribute('type') : '') || '').toLowerCase();
  const role = String(typeof el.getAttribute === 'function' ? (el.getAttribute('role') || '') : (el.role || '')).toLowerCase();
  return tag === 'button'
    || role === 'button'
    || (tag === 'input' && (type === 'submit' || type === 'button'));
}

function isCheckboxCheckedElement(el) {
  if (!el || typeof el !== 'object') return false;
  if (el.checked === true) return true;
  return typeof el.getAttribute === 'function' && el.getAttribute('aria-checked') === 'true';
}

export function detectCaptchaWidgets() {
  const docKind = captchaKindFromUrlText(location.href);
  if (docKind) {
    const entry = {
      kind: docKind,
      hasToken: null,
      checkboxChecked: null,
      verifying: false,
      challengeVisible: false,
      seen: false,
      source: 'frame',
    };
    for (const el of document.querySelectorAll('[name="g-recaptcha-response"], [name="h-captcha-response"], [name="cf-turnstile-response"]')) {
      if (captchaKindFromTokenNameText(el.getAttribute('name') || '') !== docKind) continue;
      entry.seen = true;
      entry.hasToken = Boolean(String(el.value || '').trim()) || entry.hasToken === true;
    }
    const checkboxSelector = docKind === 'turnstile' ? '[role="checkbox"], input[type="checkbox"]' : '[role="checkbox"]';
    const checkboxes = [...document.querySelectorAll(checkboxSelector)];
    for (const el of checkboxes) {
      const checked = isCheckboxCheckedElement(el);
      const visible = isVisibleElement(el);
      if (!checked && !visible) continue;
      entry.seen = true;
      entry.checkboxChecked = entry.checkboxChecked === true || checked ? true : false;
    }
    entry.verifying = [...document.querySelectorAll('.recaptcha-checkbox-spinner, [class*="recaptcha-checkbox-spinner"], .hcaptcha-spinner, .loading-spinner, #verifying, .verifying-spinner')].some(isVisibleElement);
    if (docKind === 'recaptcha') {
      entry.challengeVisible = [...document.querySelectorAll('.rc-imageselect-tile, .rc-imageselect-payload, #rc-imagetile, [class*="rc-imageselect"]')].some(isVisibleElement);
    } else if (docKind === 'hcaptcha') {
      entry.challengeVisible = [...document.querySelectorAll('#challenge-container, [data-hcaptcha-challenge], .challenge-container')].some(isVisibleElement);
    } else if (docKind === 'turnstile') {
      entry.challengeVisible = [...document.querySelectorAll('[data-turnstile-challenge], [class*="turnstile-challenge"], [class*="interactive-challenge"], [id*="challenge-dialog"], [class*="challenge-dialog"], .cf-challenge, .ctp-challenge, #turnstile-challenge')].some(isVisibleElement);
    }
    if (entry.challengeVisible || entry.verifying) entry.seen = true;
    return [entry];
  }

  const widgets = [];
  const matchedContainers = new Set();
  const ownerFormOf = (el) => {
    if (!el || typeof el !== 'object') return null;
    if (el.form && typeof el.form === 'object') return el.form;
    return typeof el.closest === 'function' ? el.closest('form') : null;
  };
  let cachedScriptKind;
  const soleScriptKind = () => {
    if (cachedScriptKind === undefined) {
      const kinds = new Set();
      for (const script of document.querySelectorAll('script[src]')) {
        const scriptKind = captchaKindFromUrlText(script.src || script.getAttribute('src') || '');
        if (scriptKind) kinds.add(scriptKind);
      }
      cachedScriptKind = kinds.size === 1 ? [...kinds][0] : '';
    }
    return cachedScriptKind;
  };
  const hasCaptchaContainerHint = (el) => {
    const getAttr = (name) => (typeof el.getAttribute === 'function' ? (el.getAttribute(name) || '') : '');
    const text = [el.className, el.id || getAttr('id'), getAttr('aria-label')].join(' ').toLowerCase();
    if (/captcha|turnstile/.test(text)) return true;
    return Boolean(getAttr('data-callback') || getAttr('data-expired-callback') || getAttr('data-error-callback') || getAttr('data-action'));
  };
  const findKindForContainer = (el) => {
    const classes = String(el.className || '');
    if (classes.includes('cf-turnstile')) return 'turnstile';
    if (classes.includes('h-captcha')) return 'hcaptcha';
    if (classes.includes('g-recaptcha')) return 'recaptcha';
    const holder = typeof el.closest === 'function' ? el.closest('.g-recaptcha, .h-captcha, .cf-turnstile') : null;
    if (holder && holder !== el) return findKindForContainer(holder);
    if (typeof el.querySelectorAll === 'function') {
      for (const frame of el.querySelectorAll('iframe[src], frame[src]')) {
        const frameKind = captchaKindFromUrlText(frame.src || frame.getAttribute('src') || '');
        if (frameKind) return frameKind;
      }
    }
    return hasCaptchaContainerHint(el) ? soleScriptKind() : '';
  };

  for (const el of document.querySelectorAll('[name="g-recaptcha-response"], [name="h-captcha-response"], [name="cf-turnstile-response"]')) {
    const kind = captchaKindFromTokenNameText(el.getAttribute('name') || '');
    if (!kind) continue;
    const container = typeof el.closest === 'function' ? el.closest('.g-recaptcha, .h-captcha, .cf-turnstile, [data-sitekey]') : null;
    if (container) matchedContainers.add(container);
    widgets.push({
      kind,
      hasToken: Boolean(String(el.value || '').trim()),
      checkboxChecked: null,
      verifying: false,
      challengeVisible: false,
      seen: true,
      submitTrigger: container ? isSubmitTriggerElement(container) : false,
      source: 'host',
      _tokenEl: el,
      _container: container,
    });
  }

  const containers = [
    ...document.querySelectorAll('.g-recaptcha, .h-captcha, .cf-turnstile'),
    ...document.querySelectorAll('[data-sitekey]'),
  ];
  const seenContainers = new Set();
  for (const el of containers) {
    if (!el || seenContainers.has(el)) continue;
    seenContainers.add(el);
    if (matchedContainers.has(el)) continue;
    const kind = findKindForContainer(el);
    if (!kind) continue;
    const submitTrigger = isSubmitTriggerElement(el);
    const containing = widgets.find((w) => w.kind === kind && !w._container && w._tokenEl && el.contains(w._tokenEl));
    if (containing) {
      containing._container = el;
      if (submitTrigger) containing.submitTrigger = true;
      matchedContainers.add(el);
      continue;
    }
    const elForm = ownerFormOf(el);
    const sameFormToken = elForm
      ? widgets.find((w) => w.kind === kind && !w._container && w._tokenEl && ownerFormOf(w._tokenEl) === elForm)
      : null;
    if (sameFormToken) {
      sameFormToken._container = el;
      if (submitTrigger) sameFormToken.submitTrigger = true;
      matchedContainers.add(el);
      continue;
    }
    matchedContainers.add(el);
    widgets.push({
      kind,
      hasToken: null,
      checkboxChecked: null,
      verifying: false,
      challengeVisible: false,
      seen: true,
      submitTrigger,
      source: 'host',
      _tokenEl: null,
      _container: el,
    });
  }

  for (const el of document.querySelectorAll('iframe[src], frame[src]')) {
    const kind = captchaKindFromUrlText(el.src || el.getAttribute('src') || '');
    if (!kind) continue;
    if (widgets.some((w) => w.kind === kind)) continue;
    widgets.push({
      kind,
      hasToken: null,
      checkboxChecked: null,
      verifying: false,
      challengeVisible: false,
      seen: true,
      submitTrigger: false,
      source: 'host',
      _tokenEl: null,
      _container: null,
    });
  }

  const detectedKinds = [...new Set(widgets.map((w) => w.kind).filter(Boolean))];
  const fallbackKind = detectedKinds.length === 1 ? detectedKinds[0] : 'recaptcha';
  for (const el of document.querySelectorAll('[role="checkbox"]')) {
    const label = String(el.getAttribute('aria-label') || el.textContent || '').slice(0, 160);
    if (!HUMAN_LABEL_PATTERN.test(label)) continue;
    const checked = isCheckboxCheckedElement(el);
    const visible = isVisibleElement(el);
    if (!checked && !visible) continue;
    const target = widgets.find((w) => w.kind === fallbackKind && w.checkboxChecked === null);
    if (target) {
      target.seen = true;
      target.checkboxChecked = checked;
    } else {
      widgets.push({
        kind: fallbackKind,
        hasToken: null,
        checkboxChecked: checked,
        verifying: false,
        challengeVisible: false,
        seen: true,
        submitTrigger: false,
        source: 'host',
        _tokenEl: null,
        _container: null,
      });
    }
  }

  return widgets.map((entry) => ({
    kind: entry.kind,
    hasToken: entry.hasToken,
    checkboxChecked: entry.checkboxChecked,
    verifying: entry.verifying,
    challengeVisible: entry.challengeVisible,
    source: entry.source,
    ...(entry._container ? { hasContainer: true } : {}),
    ...(entry.submitTrigger ? { submitTrigger: true } : {}),
    seen: Boolean(entry.seen),
  }));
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
      isSubmitTriggerElement,
      isCheckboxCheckedElement,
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
  if (entry.verifying) return 'verifying';
  if (entry.hasToken === true) return 'solved';
  if (entry.checkboxChecked === true) return entry.hasToken === false ? 'verifying' : 'solved';
  if (entry.checkboxChecked === false) return 'checkbox';
  if (entry.kind === 'text') return 'input';
  if (entry.seen) return 'pending';
  return 'unknown';
}

function createCaptchaEntry(kind) {
  return {
    kind,
    hasToken: null,
    checkboxChecked: null,
    verifying: false,
    challengeVisible: false,
    seen: false,
    hasContainer: false,
    submitTrigger: false,
    frameId: '',
    refs: [],
  };
}

function addEntryRef(entry, ref) {
  const value = Number(ref);
  if (entry && Number.isInteger(value) && value > 0 && !entry.refs.includes(value)) entry.refs.push(value);
}

function mergeCaptchaFields(target, source) {
  if (source.hasToken === true) target.hasToken = true;
  else if (source.hasToken === false && target.hasToken !== true) target.hasToken = false;
  if (source.hasToken != null || source.seen === true) target.seen = true;
  if (source.checkboxChecked === true) target.checkboxChecked = true;
  else if (source.checkboxChecked === false && target.checkboxChecked !== true) target.checkboxChecked = false;
  if (source.verifying === true) target.verifying = true;
  if (source.challengeVisible === true) target.challengeVisible = true;
  if (source.hasContainer === true) target.hasContainer = true;
  if (source.submitTrigger === true) target.submitTrigger = true;
  if (source.frameId && !target.frameId) target.frameId = source.frameId;
  for (const ref of source.refs || []) addEntryRef(target, ref);
  return target;
}

function summarizeProviderKind(kind, { widgets, checkboxes, hasFrameUrl }) {
  const frameBuckets = new Map();
  const ensureFrame = (frameId) => {
    if (!frameBuckets.has(frameId)) {
      const entry = createCaptchaEntry(kind);
      entry.frameId = frameId;
      frameBuckets.set(frameId, entry);
    }
    return frameBuckets.get(frameId);
  };

  const looseCheckboxes = [];
  for (const cb of checkboxes) {
    if (cb.frameId) {
      const entry = ensureFrame(cb.frameId);
      entry.seen = true;
      addEntryRef(entry, cb.ref);
      if (cb.checked) entry.checkboxChecked = true;
      else if (entry.checkboxChecked !== true) entry.checkboxChecked = false;
    } else {
      const entry = createCaptchaEntry(kind);
      entry.seen = true;
      entry.checkboxChecked = cb.checked;
      addEntryRef(entry, cb.ref);
      looseCheckboxes.push(entry);
    }
  }

  const tokenEntries = [];
  const frameEntries = [];
  const challengeSignals = [];
  const genericEntries = [];

  const classifyWidget = (entry) => {
    const hasTokenInfo = entry.hasToken !== null;
    const hasCheckboxInfo = entry.checkboxChecked !== null || entry.verifying || entry.refs.length > 0;
    if (entry.challengeVisible && !hasCheckboxInfo && !hasTokenInfo) {
      challengeSignals.push(entry);
      return;
    }
    if (hasCheckboxInfo) {
      frameEntries.push(entry);
      return;
    }
    if (hasTokenInfo) {
      tokenEntries.push(entry);
      return;
    }
    if (entry.seen) genericEntries.push(entry);
  };

  for (const widget of widgets) {
    const entry = createCaptchaEntry(kind);
    mergeCaptchaFields(entry, widget);
    if (widget.frameId) {
      mergeCaptchaFields(ensureFrame(widget.frameId), entry);
    } else {
      classifyWidget(entry);
    }
  }

  for (const entry of frameBuckets.values()) {
    classifyWidget(entry);
  }

  for (const cb of looseCheckboxes) {
    const compatible = frameEntries.find((entry) => !entry.frameId
      && entry.refs.length === 0
      && (entry.checkboxChecked === null || entry.checkboxChecked === cb.checkboxChecked));
    if (compatible) mergeCaptchaFields(compatible, cb);
    else frameEntries.push(cb);
  }

  const pairedFrames = new Set();
  const pairedTokens = new Set();
  const entries = [];

  const pairMatching = (predicate) => {
    for (let ti = 0; ti < tokenEntries.length; ti += 1) {
      if (pairedTokens.has(ti)) continue;
      const token = tokenEntries[ti];
      const fi = frameEntries.findIndex((frame, index) => !pairedFrames.has(index) && predicate(token, frame));
      if (fi < 0) continue;
      pairedTokens.add(ti);
      pairedFrames.add(fi);
      entries.push(mergeCaptchaFields(mergeCaptchaFields(createCaptchaEntry(kind), token), frameEntries[fi]));
    }
  };

  pairMatching((token, frame) => token.hasToken === true && frame.checkboxChecked === true);
  pairMatching((token, frame) => token.hasToken === false && (frame.checkboxChecked === false || frame.verifying));
  pairMatching((token, frame) => !(token.hasToken === true && frame.checkboxChecked === false)
    && !(token.hasToken === false && frame.checkboxChecked === true));
  if (tokenEntries.length === 1 && frameEntries.length === 1 && pairedTokens.size === 0 && pairedFrames.size === 0) {
    pairMatching(() => true);
  }

  for (let ti = 0; ti < tokenEntries.length; ti += 1) {
    if (!pairedTokens.has(ti)) entries.push(tokenEntries[ti]);
  }
  for (let fi = 0; fi < frameEntries.length; fi += 1) {
    if (!pairedFrames.has(fi)) entries.push(frameEntries[fi]);
  }

  const consumedGenerics = new Set();
  for (let gi = 0; gi < genericEntries.length; gi += 1) {
    if (!genericEntries[gi].submitTrigger) continue;
    const tokenTarget = entries.find((entry) => !entry.submitTrigger
      && !entry.hasContainer
      && entry.hasToken === false
      && entry.checkboxChecked === null
      && !entry.verifying
      && !entry.challengeVisible
      && entry.refs.length === 0);
    if (!tokenTarget) continue;
    tokenTarget.submitTrigger = true;
    consumedGenerics.add(gi);
  }
  const unconsumedSubmitGenerics = [];
  const plainGenerics = [];
  for (let gi = 0; gi < genericEntries.length; gi += 1) {
    if (consumedGenerics.has(gi)) continue;
    if (genericEntries[gi].submitTrigger) unconsumedSubmitGenerics.push(genericEntries[gi]);
    else plainGenerics.push(genericEntries[gi]);
  }
  const absorbableCount = entries.filter((entry) => !entry.submitTrigger && !entry.hasContainer && entry.hasToken !== true).length;
  for (const entry of unconsumedSubmitGenerics) entries.push(entry);
  if (absorbableCount < plainGenerics.length) {
    for (const entry of plainGenerics.slice(absorbableCount)) entries.push(entry);
  }

  for (const signal of challengeSignals) {
    const target = entries.find((entry) => !entry.challengeVisible && captchaStateOf(entry) !== 'solved');
    if (target) target.challengeVisible = true;
    else entries.push(signal);
  }

  if (!entries.length && hasFrameUrl) {
    entries.push(createCaptchaEntry(kind));
  }
  return entries;
}

export function summarizeCaptchas({ widgets = [], frameUrls = [], elements = [], hiddenFrameIds = [] } = {}) {
  const hiddenIds = new Set(
    (Array.isArray(hiddenFrameIds) ? hiddenFrameIds : []).filter((id) => typeof id === 'string' && id),
  );
  const widgetsByKind = new Map();
  const checkboxesByKind = new Map();
  const frameKinds = new Set();
  const textEntry = createCaptchaEntry('text');

  const pushTo = (map, kind, item) => {
    if (!kind) return;
    if (!map.has(kind)) map.set(kind, []);
    map.get(kind).push(item);
  };

  for (const widget of Array.isArray(widgets) ? widgets : []) {
    if (!widget?.kind) continue;
    if (widget.frameId && hiddenIds.has(widget.frameId)) continue;
    pushTo(widgetsByKind, widget.kind, widget);
  }
  for (const url of Array.isArray(frameUrls) ? frameUrls : []) {
    const kind = captchaKindOfUrl(url);
    if (kind) frameKinds.add(kind);
  }
  const widgetKinds = [...new Set([...widgetsByKind.keys()].filter((kind) => kind && kind !== 'text'))];
  const fallbackKind = widgetKinds.length === 1 ? widgetKinds[0] : 'recaptcha';
  for (const el of Array.isArray(elements) ? elements : []) {
    if (!el || typeof el !== 'object') continue;
    const elFrameId = typeof el.frameId === 'string' ? el.frameId : '';
    if (elFrameId && hiddenIds.has(elFrameId)) continue;
    const label = elementKeyFields(el);
    const providerKind = captchaKindOfHost(el.sourceOrigin) || el.captchaKind || '';
    const isCheckbox = el.role === 'checkbox' || el.type === 'checkbox';
    if (providerKind && providerKind !== 'text' && isCheckbox) {
      const checked = el.checked === true || String(el.state || '').split(',').includes('checked');
      pushTo(checkboxesByKind, providerKind, {
        ref: el.ref,
        frameId: elFrameId,
        checked,
      });
      continue;
    }
    if (!providerKind && el.role === 'checkbox' && !elFrameId && HUMAN_LABEL_PATTERN.test(label)) {
      const checked = el.checked === true || String(el.state || '').split(',').includes('checked');
      pushTo(checkboxesByKind, fallbackKind, {
        ref: el.ref,
        frameId: '',
        checked,
      });
      continue;
    }
    const tag = String(el.tag || '').toLowerCase();
    const type = String(el.type || '').toLowerCase();
    if (tag === 'input' && !['password', 'hidden', 'checkbox', 'radio', 'file', 'submit', 'button'].includes(type) && TEXT_CAPTCHA_PATTERN.test(label)) {
      textEntry.seen = true;
      addEntryRef(textEntry, el.ref);
    }
  }

  const allKinds = new Set([...widgetsByKind.keys(), ...checkboxesByKind.keys(), ...frameKinds]);
  const summarized = [];
  for (const kind of allKinds) {
    if (kind === 'text') continue;
    summarized.push(...summarizeProviderKind(kind, {
      widgets: widgetsByKind.get(kind) || [],
      checkboxes: checkboxesByKind.get(kind) || [],
      hasFrameUrl: frameKinds.has(kind),
    }));
  }
  if (textEntry.seen) summarized.push(textEntry);

  return summarized
    .map((entry) => {
      const refs = [...entry.refs].sort((a, b) => a - b);
      return {
        kind: entry.kind,
        state: captchaStateOf(entry),
        hasToken: Boolean(entry.hasToken),
        ref: refs[0] ?? null,
        refs,
        ...(entry.submitTrigger ? { submitTrigger: true } : {}),
      };
    })
    .sort((a, b) => STATE_PRIORITY.indexOf(a.state) - STATE_PRIORITY.indexOf(b.state)
      || String(a.kind).localeCompare(String(b.kind))
      || (a.ref ?? Infinity) - (b.ref ?? Infinity));
}

export function manualCaptchasOf(captchas) {
  if (!Array.isArray(captchas)) return [];
  return captchas.filter((entry) => entry?.state === 'challenge');
}

export function manualCaptchaOf(captchas) {
  return manualCaptchasOf(captchas)[0] || null;
}

export function needsManualCaptcha(captchas) {
  return Boolean(manualCaptchaOf(captchas));
}

export function captchaSignature(captchas) {
  if (!Array.isArray(captchas) || !captchas.length) return '';
  return captchas
    .map((entry) => [
      entry.kind || '',
      entry.state || '',
      (entry.refs || []).join(','),
      entry.hasToken ? 1 : 0,
      ...(entry.submitTrigger ? [1] : []),
    ].join(':'))
    .join(';');
}

export function formatCaptchaLines(captchas, { interactive = true, readOnly = false } = {}) {
  if (!Array.isArray(captchas) || !captchas.length) return [];
  const kindTotals = new Map();
  for (const entry of captchas) {
    if (entry?.kind) kindTotals.set(entry.kind, (kindTotals.get(entry.kind) || 0) + 1);
  }
  const kindSeen = new Map();
  const lines = [];
  for (const entry of captchas) {
    if (!entry || typeof entry !== 'object' || !entry.kind) continue;
    const index = (kindSeen.get(entry.kind) || 0) + 1;
    kindSeen.set(entry.kind, index);
    const label = (kindTotals.get(entry.kind) || 0) > 1 ? `${entry.kind} captcha #${index}` : `${entry.kind} captcha`;
    const refNote = entry.ref != null ? ` ref ${entry.ref}` : '';
    switch (entry.state) {
      case 'solved':
        lines.push(`${label} solved${entry.hasToken ? ' (token ready)' : ''}.`);
        break;
      case 'checkbox':
        if (readOnly) {
          lines.push(`${label} checkbox is not verified yet${refNote}. This run is read-only; do not click it. If it blocks the goal, finish with done { goalAchieved: false }.`);
        } else {
          lines.push(entry.ref != null
            ? `${label} checkbox is not verified yet (ref ${entry.ref}). Click ref ${entry.ref} once, then wait for the next observation before submitting.`
            : `${label} checkbox is present but no clickable ref was read. Click the visible checkbox with click_at from a screenshot when one is attached, then wait for the next observation.`);
        }
        break;
      case 'verifying':
        lines.push(`${label} verification is in progress. Wait for the next observation; do not click or submit yet.`);
        break;
      case 'challenge':
        if (readOnly) {
          lines.push(`${label} challenge is showing and needs a person to complete it in the page before the goal can continue. This run is read-only; do not try to solve it, and finish with done { goalAchieved: false } if it blocks the goal.`);
        } else if (interactive) {
          lines.push(`${label} challenge is showing and needs a person to complete it in the page. Do not try to solve it yourself; finish with done { goalAchieved: false } unless the user note directs another path.`);
        } else {
          lines.push(`${label} challenge is showing and needs a person to complete it in the page before the goal can continue. Do not try to solve it yourself; finish with done { goalAchieved: false }.`);
        }
        break;
      case 'pending':
        if (readOnly) {
          lines.push(`${label} token is not ready yet. This run is read-only; do not submit the form. If it blocks the goal, finish with done { goalAchieved: false }.`);
        } else {
          lines.push(entry.submitTrigger
            ? `${label} runs when the form is submitted (no token until you click submit). Submit the form once when ready, then wait for the next observation; do not submit repeatedly.`
            : `${label} token is not ready yet (invisible or managed check). Wait briefly once and recheck; if the token is still empty after waiting and the form is ready, submit once to trigger on-submit execution, then wait for the next observation instead of submitting repeatedly.`);
        }
        break;
      case 'input':
        if (readOnly) {
          lines.push(`text captcha input${refNote} is present. This run is read-only; do not type into it. If it blocks the goal, finish with done { goalAchieved: false }.`);
        } else {
          lines.push(`text captcha input${refNote} needs the code shown on the page.`);
        }
        break;
      default:
        if (readOnly) {
          lines.push(`${label} widget frame is present but its state could not be read. This run is read-only; do not click it. If it blocks the goal, finish with done { goalAchieved: false }.`);
        } else {
          lines.push(`${label} widget frame is present but its state could not be read. If a checkbox is visible in a screenshot, click it with click_at and then wait; otherwise wait and re-observe.`);
        }
        break;
    }
  }
  return lines;
}
