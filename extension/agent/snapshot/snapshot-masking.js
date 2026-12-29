import { clipText } from '../page-tools.js';
import { SECRET_VALUE_MIN_LENGTH } from '../../settings/secret-values.js';

export function hiddenStyle(style) {
  return style.display === 'none' || style.contentVisibility === 'hidden';
}

export function parentNodeOf(node) {
  return node.assignedSlot || node.parentElement || node.getRootNode?.()?.host || null;
}

export function childNodesOf(node) {
  if (node?.shadowRoot) return node.shadowRoot.childNodes;
  if (node?.tagName === 'SLOT' && typeof node.assignedNodes === 'function') {
    const assigned = node.assignedNodes({ flatten: true });
    if (assigned.length) return assigned;
  }
  return node?.childNodes || node?.children || [];
}

export function closedDetailsSummary(node) {
  return Array.prototype.find.call(node.children || [], (child) => child.tagName === 'SUMMARY');
}

export function visibleChildNodesOf(node) {
  if (node.tagName !== 'DETAILS' || node.open) return childNodesOf(node);
  const summary = closedDetailsSummary(node);
  return summary ? [summary] : [];
}

export function insideClosedDetails(node) {
  for (let child = node, parent; (parent = parentNodeOf(child)); child = parent) {
    if (parent.tagName === 'DETAILS' && !parent.open && closedDetailsSummary(parent) !== child) return true;
  }
  return false;
}

export function hasLayoutBox(el, rect) {
  if (!(rect.width > 0 && rect.height > 0)) return false;
  const formControl = /^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName);
  if (typeof el.checkVisibility === 'function') {
    if (!el.checkVisibility({ checkOpacity: !formControl, checkVisibilityCSS: true })) return false;
    if (!formControl) return true;
    for (let parent = parentNodeOf(el); parent; parent = parentNodeOf(parent)) {
      const style = computedStyleOf(parent);
      if (style?.display === 'contents' || (!style?.display && parent.tagName === 'SLOT')) continue;
      if (style && hiddenStyle(style)) return false;
      if (typeof parent.checkVisibility === 'function') {
        return parent.checkVisibility({ checkOpacity: true, checkVisibilityCSS: false });
      }
      if (style?.opacity === '0') return false;
    }
    return true;
  }
  const style = computedStyleOf(el);
  return !style || (!hiddenStyle(style) && !['hidden', 'collapse'].includes(style.visibility) && (formControl || style.opacity !== '0'));
}

const SENSITIVE_BODY_LABELS = [
  'password', 'passwd', 'pwd', 'passcode', 'passphrase', 'passwort', 'kennwort',
  'mot\\s+de\\s+passe', 'contraseña',
  'api[\\s_-]*key', 'access[\\s_-]*key', 'secret[\\s_-]*key', 'private[\\s_-]*key', 'client[\\s_-]*secret',
  'access[\\s_-]*token', 'auth[\\s_-]*token', 'refresh[\\s_-]*token', 'api[\\s_-]*token',
  'secret', 'token', 'one[\\s_-]*time[\\s_-]*code', 'otp', 'pin', 'cvc', 'cvv', 'security[\\s_-]*code',
  'card[\\s_-]*(?:number|no|num)', 'credit[\\s_-]*card', 'debit[\\s_-]*card',
  'account[\\s_-]*(?:number|no|num)', 'ssn', 'social[\\s_-]*security[\\s_-]*number',
  'passport[\\s_-]*(?:number|no|num)',
  '비밀번호', '패스워드', '비번', '암호(?!화|문|\\s*(?:방식|알고리즘))',
  '인증\\s*(?:번호|코드)', '보안\\s*(?:코드|문자)', '카드\\s*번호', '계좌\\s*번호',
  '주민등록번호', '여권\\s*번호', 'パスワード', '密码', '密碼',
].join('|');
const QUOTED_SENSITIVE_VALUE = String.raw`"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'`;
const SENSITIVE_BODY_VALUE = String.raw`\{\{secret:[^{}]+\}\}` + '|' + QUOTED_SENSITIVE_VALUE + '|' + '\\(filled, \\d+ chars\\)|\\d[\\d -]{6,}\\d(?=$|[\\s,;|)\\]}"\'\\r\\n])|[^\\s,;|)\\]}"\'\\r\\n]+';
const SENSITIVE_BODY_SEPARATED_RE = new RegExp(`(^|[\\s,;|(\\["'?&#_]|(?<!\\{)\\{)(?!\\{)(${SENSITIVE_BODY_LABELS})(["']?\\s*[:=：]\\s*)(${SENSITIVE_BODY_VALUE})`, 'gim');
const SENSITIVE_BODY_SPACED_RE = new RegExp(`(^|[\\s,;|(\\["'?&#_]|(?<!\\{)\\{)(?!\\{)(${SENSITIVE_BODY_LABELS})(\\s+)(${SENSITIVE_BODY_VALUE})`, 'gim');

export function redactSensitiveBodyText(text) {
  if (typeof text !== 'string' || !text) return '';

  const luhnValid = (digits) => {
    if (!/^\d{13,19}$/.test(digits) || /^(\d)\1+$/.test(digits)) return false;
    let sum = 0;
    let alt = false;
    for (let i = digits.length - 1; i >= 0; i -= 1) {
      let n = Number(digits[i]);
      if (alt) {
        n *= 2;
        if (n > 9) n -= 9;
      }
      sum += n;
      alt = !alt;
    }
    return sum % 10 === 0;
  };

  const isAlreadyMasked = (val) => /^\(filled, \d+ chars\)$/.test(val) || /^[*•●·∙]{3,}$/.test(val);

  const isSecretLikeToken = (val) => {
    if (!val || val.length < 3 || isAlreadyMasked(val)) return false;
    if (/\d/.test(val)) return true;
    if (/^[A-Z0-9_-]{4,}$/.test(val) && (val.match(/[A-Z]/g) || []).length >= 2) return true;
    if (/[a-z][A-Z]/.test(val)) return true;
    if (/[!@#$%^&*_+=~`|\\/<>]/.test(val)) return true;
    return false;
  };

  const nonSecretWords = /^(?:required|optional|none|null|undefined|n\/a|na|hidden|masked|redacted|empty|unknown|invalid|valid|incorrect|correct|enabled|disabled|active|inactive|true|false|yes|no|필수|선택|없음)$/i;
  const isCardOrFormattedId = (val) => /^\d[\d -]{6,}\d$/.test(val);
  const isCredentialLabel = (label) => /^(?:password|passwd|pwd|passcode|passphrase|secret|token|(?:api|access|auth|refresh|private|client|secret)[\s_-]*(?:key|token|secret)|비밀번호|패스워드|비번|암호|パスワード|密码|密碼)$/i.test(label);

  let out = text;

  out = out.replace(
    /\b(Bearer|Basic)\s+([A-Za-z0-9._~+/=-]*\b[+/]*=*)/gi,
    (full, scheme, token) => (token.length >= 16 ? `${scheme} ${maskSensitiveText(token)}` : full),
  );

  out = out.replace(
    /\b((?:sk|pk)_(?:live|test)_[A-Za-z0-9]{12,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|xox[baprs]-[0-9A-Za-z-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g,
    (token) => maskSensitiveText(token),
  );

  out = out.replace(
    /(?<![\dA-Za-z_-])(\d{4}[ -]\d{6}[ -]\d{5}|\d{4}(?:[ -]\d{4}){2,3}(?:[ -]\d{1,4})?|\d{13,19})(?![\dA-Za-z_-])/g,
    (match) => (luhnValid(match.replace(/[ -]/g, '')) ? maskSensitiveText(match) : match),
  );

  out = out.replace(SENSITIVE_BODY_SEPARATED_RE, (full, prefix, label, sep, value, offset, whole) => {
    if ((value.startsWith('"') || value.startsWith("'")) && value.endsWith(value[0])) {
      const inner = value.slice(1, -1);
      return inner && !isAlreadyMasked(inner) && !/^\{\{secret:[^{}]+\}\}$/.test(inner) ? `${prefix}${label}${sep}${value[0]}${maskSensitiveText(inner)}${value[0]}` : full;
    }
    if (isAlreadyMasked(value) || /^\{\{secret:[^{}]+\}\}$/.test(value)) return full;
    if (isCardOrFormattedId(value)) return `${prefix}${label}${sep}${maskSensitiveText(value)}`;
    if (value.length < 3 || nonSecretWords.test(value)) return full;
    const rest = whole.slice(offset + full.length).split(/\r?\n/)[0];
    const hasTrailingProse = /^\s+[a-z가-힣]/i.test(rest) && !/^\s*(?:[,;|]|$)/.test(rest);
    const startsInstruction = /^(?:must|should|cannot|needs?|requires?|please|enter|choose|use)$/i.test(value);
    if (hasTrailingProse && !isSecretLikeToken(value) && (!isCredentialLabel(label) || startsInstruction)) return full;
    return `${prefix}${label}${sep}${maskSensitiveText(value)}`;
  });

  out = out.replace(SENSITIVE_BODY_SPACED_RE, (full, prefix, label, space, value) => {
    if ((value.startsWith('"') || value.startsWith("'")) && value.endsWith(value[0])) {
      const inner = value.slice(1, -1);
      if (/^\{\{secret:[^{}]+\}\}$/.test(inner)) return full;
      return (isSecretLikeToken(inner) || (isCredentialLabel(label) && inner && !isAlreadyMasked(inner))) ? `${prefix}${label}${space}${value[0]}${maskSensitiveText(inner)}${value[0]}` : full;
    }
    if (isAlreadyMasked(value) || /^\{\{secret:[^{}]+\}\}$/.test(value)) return full;
    if (isCardOrFormattedId(value) || isSecretLikeToken(value)) {
      return `${prefix}${label}${space}${maskSensitiveText(value)}`;
    }
    return full;
  });

  return out;
}

export function maskSensitiveText(text) {
  if (typeof text !== 'string' || !text) return '';
  if (/^\(filled, \d+ chars\)$/.test(text)) return text;
  return `(filled, ${text.length} chars)`;
}

const DATE_PART_RE = /^(?:\d{4}([-/.])(?:1[0-2]|0?[1-9])\1(?:[12]\d|3[01]|0?[1-9])(?!\d)|(?:1[0-2]|0?[1-9])([-/.])(?:[12]\d|3[01]|0?[1-9])\2\d{4}(?!\d)|(?:[12]\d|3[01]|0?[1-9])([-/.])(?:1[0-2]|0?[1-9])\3\d{4}(?!\d))/;
const TIME_PART_RE = /^(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?!\d)/;
const TIMEZONE_PART_RE = /^(?:(?:\s*(?:[Zz](?![A-Za-z0-9])|[+-](?:[01]\d|2[0-3]):?[0-5]\d(?!\d)))|(?:\s+(?!to(?:\s|$))[A-Za-z]{2,6}(?![A-Za-z0-9]))|(?:\s*\([A-Za-z_]+(?:\/[A-Za-z_-]+)+\)))/;
const RANGE_SEP_RE = /^(?:\s*[-~@]\s*|\s+to\s+)/i;

function consumeDateTimeWithTz(str) {
  let rest = null;
  const dateMatch = DATE_PART_RE.exec(str);
  if (dateMatch) {
    rest = str.slice(dateMatch[0].length);
    if (!/^[Tt ]/.test(rest)) return rest;
    const timeMatch = TIME_PART_RE.exec(rest.slice(1));
    if (!timeMatch) return rest;
    rest = rest.slice(1 + timeMatch[0].length);
  } else {
    const timeMatch = TIME_PART_RE.exec(str);
    if (!timeMatch) return null;
    rest = str.slice(timeMatch[0].length);
  }
  const tzMatch = TIMEZONE_PART_RE.exec(rest);
  if (tzMatch) {
    rest = rest.slice(tzMatch[0].length);
  }
  return rest;
}

function isExemptDateTimeValue(normalized) {
  let rest = consumeDateTimeWithTz(normalized);
  if (rest === null) return false;
  if (rest) {
    const sepMatch = RANGE_SEP_RE.exec(rest);
    if (sepMatch) {
      const afterSecond = consumeDateTimeWithTz(rest.slice(sepMatch[0].length));
      if (afterSecond === null) return false;
      rest = afterSecond;
    }
  }
  if (rest) {
    const parenDate = /^\s*\(([^)]+)\)$/.exec(rest);
    if (!parenDate) return false;
    const inner = parenDate[1].trim();
    const innerMatch = DATE_PART_RE.exec(inner);
    if (!innerMatch || innerMatch[0].length !== inner.length) return false;
    rest = '';
  }
  return rest === '';
}

function hasLongDigitRun(value) {
  const normalized = String(value || '')
    .normalize('NFKC')
    .replace(/[\p{Mn}\p{Me}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '')
    .replace(/(?![0-9])\p{Nd}/gu, (ch) => {
      let cp = ch.codePointAt(0);
      let offset = 0;
      while (cp > 0 && /^\p{Nd}$/u.test(String.fromCodePoint(cp - 1))) {
        cp -= 1;
        offset += 1;
      }
      return String(offset % 10);
    })
    .replace(/\s+/g, ' ')
    .replace(/[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g, '-')
    .trim();
  if (isExemptDateTimeValue(normalized)) return false;
  const digitRuns = normalized.match(/\d+(?:[^\p{L}\d]+\d+)*/gu) || [];
  return digitRuns.some((run) => run.replace(/\D+/g, '').length >= 10);
}

export function maskSelectValue(value) {
  const raw = String(value || '');
  if (!raw) return '';
  if (hasSensitivePlainTextKeyword(raw) || hasLongDigitRun(raw)) {
    return maskSensitiveText(raw);
  }
  return redactSensitiveBodyText(raw);
}

export function maskSelectOptionLabel(label) {
  const plainMasked = maskSensitivePlainText(redactSensitiveBodyText(label));
  return hasLongDigitRun(plainMasked) ? maskSensitiveText(plainMasked) : plainMasked;
}

const SENSITIVE_LATIN_KEYWORDS = String.raw`social[\s_-]+security[\s_-]+number|one[\s_-]*time[\s_-]*code|(?:credit|debit)[\s_-]*card|card[\s_-]*(?:number|no|num|exp(?:iry|iration)?|cvc|cvv|code)|security[\s_-]*code|account[\s_-]*(?:number|no|num)|driver[\s_-]*license|passport(?:[\s_-]*(?:number|no|num))?|exp(?:iry|iration|ire)?[\s_-]*(?:date|month|year)?|mot[\s_-]+de[\s_-]+passe|contraseña|passwort|kennwort|password|passwd|passcode|pwd|otp|pin|cvc|cvv|iban|rrn|ssn`;
const SENSITIVE_KOREAN_VALUE_KEYWORDS = String.raw`비밀번호|패스워드|비번|인증[ \t]*번호|카드[ \t]*번호|계좌[ \t]*번호|주민(?:[ \t]*등록)?[ \t]*번호|외국인[ \t]*등록[ \t]*번호|운전[ \t]*면허[ \t]*번호|여권[ \t]*번호`;
const SENSITIVE_CJK_KEYWORDS = String.raw`密码|密碼|パスワード`;
const SENSITIVE_PLAIN_TEXT_KEYWORDS = String.raw`(?:${SENSITIVE_LATIN_KEYWORDS}|비밀번호|패스워드|비번|암호|인증[ \t]*(?:번호|코드|문자)|보안[ \t]*(?:문자|코드)|(?:신용|체크|법인)[ \t]*카드|카드[ \t]*번호|만료[ \t]*일|유효[ \t]*기간|계좌(?:[ \t]*번호)?|주민(?:등록)?(?:[ \t]*번호)?|외국인[ \t]*등록(?:[ \t]*번호)?|운전[ \t]*면허(?:[ \t]*번호)?|여권(?:[ \t]*번호)?|${SENSITIVE_CJK_KEYWORDS})`;

function hasSensitivePlainTextKeyword(text) {
  if (typeof text !== 'string' || !text) return false;
  const pattern = new RegExp(
    `(?<![a-z])(?:${SENSITIVE_LATIN_KEYWORDS})(?![a-z])|${SENSITIVE_KOREAN_VALUE_KEYWORDS}|${SENSITIVE_CJK_KEYWORDS}`,
    'i',
  );
  return pattern.test(text);
}

export function maskSensitivePlainText(text) {
  if (typeof text !== 'string' || !text) return '';
  const pattern = new RegExp(
    `(^|[\\s([{"'“‘,;|?&#_])(${SENSITIVE_PLAIN_TEXT_KEYWORDS})(["']?[ \\t]*[:=：][ \\t]*|[ \\t]+)(${QUOTED_SENSITIVE_VALUE}|\\{\\{secret:[^{}]+\\}\\}|\\(filled,[ \\t]*\\d+[ \\t]*chars\\)|(?:\\d{3,}(?:[ \\t-]+\\d+)*|\\d{1,2}\\/\\d{2,4})(?=$|[\\s,;|)\\]}])|\\S+)`,
    'gi',
  );
  return text.replace(pattern, (full, prefix, label, sep, value) => {
    if (/^\(filled,\s*\d+\s*chars\)$/i.test(value) || /^\{\{secret:[^{}]+\}\}$/.test(value)) return full;
    const flags = sensitiveFieldFlags({ label });
    if (!flags.isPassword && !flags.isPayment && !flags.isIdentity) return full;
    if ((value.startsWith('"') || value.startsWith("'")) && value.endsWith(value[0])) {
      const inner = value.slice(1, -1);
      if (/^\(filled,\s*\d+\s*chars\)$/i.test(inner) || /^\{\{secret:[^{}]+\}\}$/.test(inner) || !inner) return full;
      return `${prefix}${label}${sep}${value[0]}${maskSensitiveText(inner)}${value[0]}`;
    }
    const isGroupedDigits = /^\d+(?:[ \t-]+\d+)+$/.test(value) || /^\d{1,2}\/\d{2,4}$/.test(value);
    if (isGroupedDigits) {
      const digitCount = (value.match(/\d/g) || []).length;
      return digitCount >= 3 ? `${prefix}${label}${sep}${maskSensitiveText(value)}` : full;
    }
    if (value.length < 3) return full;
    if (!/[0-9!@#$%^&*_+\-=\\|/<>~]|[A-Z].*[A-Z]|^[a-z].*[A-Z]/.test(value)) return full;
    return `${prefix}${label}${sep}${maskSensitiveText(value)}`;
  });
}

export function stripPrivateUse(str) {
  return String(str ?? '').replace(/[\uE000-\uF8FF]/g, '');
}

export function asText(str) {
  if (!str || typeof str !== 'string') return '';
  return stripPrivateUse(str);
}

export function skippedTag(node) {
  return /^(SELECT|DATALIST|OPTION|TEXTAREA|INPUT|SCRIPT|STYLE|NOSCRIPT)$/i.test(node?.tagName || '');
}

function svgTitle(node) {
  return node?.localName === 'title' && node?.namespaceURI === 'http://www.w3.org/2000/svg';
}

export function computedStyleOf(node, pseudo) {
  try {
    const win = node?.ownerDocument?.defaultView || (typeof window !== 'undefined' ? window : null);
    if (typeof win?.getComputedStyle === 'function') return win.getComputedStyle(node, pseudo);
    if (typeof getComputedStyle === 'function') return getComputedStyle(node, pseudo);
  } catch {}
  return null;
}

function pseudoTextOf(node, pseudo) {
  const style = computedStyleOf(node, pseudo);
  if (!style || style.display === 'none' || ['hidden', 'collapse'].includes(style.visibility)) return '';
  const match = /^(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')$/.exec(style.content);
  if (!match) return '';
  return asText((match[1] ?? match[2]).replace(/\\([0-9a-fA-F]{1,6})(?:\s)?|\\([^\r\n\f])/g, (_, hex, char) => {
    if (!hex) return char;
    const code = parseInt(hex, 16);
    return String.fromCodePoint(code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? 0xfffd : code);
  }));
}

export function hiddenElement(node) {
  if (typeof node?.hasAttribute === 'function' && node.hasAttribute('hidden')) return true;
  if (typeof node?.getAttribute === 'function' && node.getAttribute('aria-hidden') === 'true') return true;
  if (svgTitle(node)) return false;
  const cs = computedStyleOf(node);
  return Boolean(cs && hiddenStyle(cs));
}

function skippedElement(node, mode = 'visible') {
  if (node?.nodeType !== 1) return false;
  return skippedTag(node) || (mode !== 'all' && hiddenElement(node));
}

function visibilityHidden(node) {
  const cs = computedStyleOf(node);
  return Boolean(cs && ['hidden', 'collapse'].includes(cs.visibility));
}

function isEmbeddedValueControl(node) {
  return /^(INPUT|TEXTAREA|SELECT)$/i.test(node?.tagName || '');
}

export function flatTextOf(node, excludeNestedButtons = false, parentShown = true, mode = 'visible', embeddedValues = false, isRoot = true, skip = null) {
  if (!node || node === skip) return '';
  if (typeof node.nodeType !== 'number' || (!node.childNodes && !node.children)) return stripPrivateUse(node.textContent);
  if (node.nodeType === 3) return (parentShown || mode === 'all') ? stripPrivateUse(node.textContent) : '';
  if (node.nodeType !== 1) return '';
  if (embeddedValues && isEmbeddedValueControl(node)) {
    for (let ancestor = node; ancestor; ancestor = parentNodeOf(ancestor)) {
      if (hiddenElement(ancestor) || visibilityHidden(ancestor)) return '';
    }
    const type = String(node.type || '').toLowerCase();
    if (['checkbox', 'radio', 'hidden', 'file', 'button', 'submit', 'reset', 'image'].includes(type)) return '';
    const value = node.tagName === 'SELECT'
      ? Array.from(node.selectedOptions || [], (option) => option.label || option.textContent || '').join(' ')
      : String(node.value || '');
    const label = accessibleName(node, node.getAttribute?.('aria-label'), false);
    const flags = sensitiveValueFlags(node, label);
    const text = isSensitiveValue(flags)
      ? maskSensitiveText(value)
      : node.tagName === 'SELECT'
        ? Array.from(node.selectedOptions || [], (option) => maskSelectOptionLabel(redactSensitiveBodyText(option.label || option.textContent || ''))).join(' ')
        : maskSensitivePlainText(redactSensitiveBodyText(value));
    return text ? ` ${stripPrivateUse(text)} ` : '';
  }
  if (!isRoot && isSensitiveValueControl(node)) return '';
  if (skippedTag(node)) return '';
  if (excludeNestedButtons && String(node.tagName || '').toUpperCase() === 'BUTTON') return '';
  const shown = !visibilityHidden(node);
  const children = visibleChildNodesOf(node);
  return Array.from(children, (child) => ((embeddedValues && isEmbeddedValueControl(child)) || !skippedElement(child, mode) ? flatTextOf(child, excludeNestedButtons, shown, mode, embeddedValues, false, skip) : '')).join('');
}

function nameContentOf(node, shown, useAlt, useText, useTitle) {
  const showPseudo = shown && useText;
  return [
    showPseudo ? pseudoTextOf(node, '::before') : '',
    ...Array.from(visibleChildNodesOf(node), (child) => nameTextOf(child, shown, useAlt, useText, useTitle)),
    showPseudo ? pseudoTextOf(node, '::after') : '',
  ].join('');
}

function nameTextOf(node, parentShown = true, useAlt = true, useText = true, useTitle = true) {
  if (node.nodeType === 3) return parentShown && useText ? stripPrivateUse(node.textContent) : '';
  if (node.nodeType !== 1 || hiddenElement(node) || isSensitiveValueControl(node)) return '';
  const shown = !visibilityHidden(node);
  const getAttr = (name) => (typeof node.getAttribute === 'function' ? node.getAttribute(name) : node[name]);
  const label = getAttr('aria-label') || (useAlt ? getAttr('alt') : '') || '';
  const own = shown ? stripPrivateUse(label).replace(/\s+/g, ' ').trim() : '';
  if (own) return ` ${own} `;
  const content = skippedTag(node) ? '' : nameContentOf(node, shown, useAlt, useText, useTitle);
  if (content.trim() || !shown || !useTitle) return content;
  const title = stripPrivateUse(getAttr('title') || '').replace(/\s+/g, ' ').trim();
  return title ? ` ${title} ` : '';
}

function nodeLabel(node, embeddedValues = false, skip = null) {
  if (!node || insideClosedDetails(node)) return '';
  if (node.nodeType === 1 && ((!isEmbeddedValueControl(node) && isSensitiveValueControl(node)) || sensitiveTextAncestorFlags(node))) return '';
  if (typeof node.cloneNode === 'function') {
    return clipText(asText(String(flatTextOf(node, node.tagName === 'LABEL', true, 'all', embeddedValues, true, skip)).replace(/\s+/g, ' ').trim()), 80);
  }
  const raw = typeof node.innerText === 'string' && node.innerText
    ? node.innerText
    : (node.textContent || '');
  return clipText(asText(String(raw).replace(/\s+/g, ' ').trim()), 80);
}

export function labelScope(el) {
  const root = typeof el.getRootNode === 'function' ? el.getRootNode() : null;
  if (root && typeof root.getElementById === 'function') return root;
  return el.ownerDocument || document;
}

export function accessibleName(el, ariaLabel, embeddedValues = false) {
  const active = accessibleName.active || (accessibleName.active = new Set());
  if (active.has(el)) return '';
  active.add(el);
  try {
    return accessibleNameOf(el, ariaLabel, embeddedValues);
  } finally {
    active.delete(el);
  }
}

function accessibleNameOf(el, ariaLabel, embeddedValues = false) {
  const labelledBy = asText(el.getAttribute('aria-labelledby') || '').trim();
  const scope = labelScope(el);
  if (labelledBy && typeof scope.getElementById === 'function') {
    const parts = [];
    const ids = labelledBy.split(/\s+/);
    for (let i = 0; i < ids.length; i += 1) {
      let node = null;
      try { node = scope.getElementById(ids[i]); } catch { node = null; }
      const text = nodeLabel(node, embeddedValues, isValueControl(el) ? el : null);
      if (text) parts.push(text);
    }
    if (parts.length) return clipText(parts.join(' '), 80);
  }
  const explicit = asText(ariaLabel || '').replace(/\s+/g, ' ').trim();
  if (explicit) return clipText(explicit, 80);
  if (el.labels && el.labels.length) {
    const parts = [];
    for (let i = 0; i < el.labels.length; i += 1) {
      const text = nodeLabel(el.labels[i]);
      if (text) parts.push(text);
    }
    if (parts.length) return clipText(parts.join(' '), 80);
  }
  let wrapping = null;
  try { wrapping = typeof el.closest === 'function' ? el.closest('label') : null; } catch { wrapping = null; }
  const wrappingText = wrapping && (wrapping.control === el || (!wrapping.control && isEditableElement(el)))
    ? nodeLabel(wrapping, false, isEditableElement(el) ? el : null)
    : '';
  if (wrappingText) return wrappingText;
  const alt = asText(el.getAttribute('alt') || '').replace(/\s+/g, ' ').trim();
  if (alt) return clipText(alt, 80);
  const placeholder = asText(el.getAttribute('placeholder') || '').replace(/\s+/g, ' ').trim();
  if (placeholder) return clipText(placeholder, 80);
  const visibleText = flatTextOf(el).replace(/\s+/g, ' ').trim();
  const hasVisibleText = visibleText !== '';
  const shown = !visibilityHidden(el);
  const textual = !skippedTag(el) && !isValueControl(el);
  const content = nameContentOf(el, shown, !hasVisibleText, textual, !hasVisibleText).replace(/\s+/g, ' ').trim();
  if (hasVisibleText) return content === visibleText ? '' : clipText(content, 80);
  if (content) return clipText(content, 80);
  const title = asText(el.getAttribute('title') || el.title || '').replace(/\s+/g, ' ').trim();
  if (title) return clipText(title, 80);
  if (el.tagName === 'A' && el.querySelector('img')) {
    const figure = typeof el.closest === 'function' ? el.closest('figure') : null;
    const caption = nodeLabel(figure?.querySelector('figcaption'));
    if (caption) return clipText(caption, 80);
  }
  const root = typeof el.getRootNode === 'function' ? el.getRootNode() : null;
  const host = root && root.host ? root.host : null;
  const hostName = host ? asText(host.getAttribute('aria-label') || host.getAttribute('label') || host.getAttribute('title') || '') : '';
  return clipText(hostName.replace(/\s+/g, ' ').trim(), 80);
}

export function sensitiveFieldFlags({ type = '', autocomplete = '', name = '', id = '', placeholder = '', label = '', inputmode = '', inputMode = '' } = {}) {
  const kind = String(type || '').toLowerCase();
  if (kind === 'checkbox' || kind === 'radio') return { isPassword: false, isPayment: false, isIdentity: false };
  const ac = String(autocomplete || '').toLowerCase();
  const im = String(inputmode || inputMode || '').toLowerCase();
  const hints = [name, id, placeholder, label].map((part) => String(part || '')).join(' ').toLowerCase();
  const isNumeric = im === 'numeric' || im === 'decimal';
  const isPassword = kind === 'password'
    || ac.includes('password')
    || ac.includes('one-time-code')
    || /(?<![a-z])(?:(?:api|access|secret|private)[\s_-]*key|client[\s_-]*secret|(?:access|auth|refresh|api)[\s_-]*token|pass[\s_-]*phrase)(?![a-z])/.test(hints)
    || /passwort|kennwort|密码|密碼|mot[\s_-]+de[\s_-]+passe|contraseña|암호(?!화|문|\s*(?:방식|알고리즘))|패스워드|비번|パスワード/.test(hints)
    || /password|passwd|passcode|비밀번호|one[\s_-]*time[\s_-]*code|인증\s*(?:번호|코드|문자)|보안\s*문자|(?<![a-z])(?:pwd|otp)(?![a-z])|(?<![a-z])(?:auth|verify|verification)[\s_-]*code(?![a-z])|(?<![a-z])pin(?![a-z])(?![\s_-]*code)/.test(hints)
    || (isNumeric && /(?<![a-z])code(?![a-z])/.test(hints) && !/pin|postal|zip|area/.test(hints));
  const isPayment = ac.includes('cc-')
    || /(?<![a-z])(?:credit[\s_-]*card|card[\s_-]*number)(?![a-z])/.test(ac)
    || /(?<![a-z])(?:cc[\s_-]*(?:number|num)|iban)(?![a-z])/.test(hints)
    || /(?:신용|체크|법인)\s*카드|카드\s*번호|(?<![a-z])(?:credit|debit)[\s_-]*card(?![a-z])|(?<![a-z])card[\s_-]*(?:number|no(?![a-z])|num(?![a-z])|exp|cvc|cvv|code)|(?<![a-z])(?:cvc|cvv)(?![a-z])|(?<![a-z])security[\s_-]*code|보안\s*코드|만료\s*일|유효\s*기간|(?<![a-z])(?:expiry|expiration|expire[\s_-]*date)(?![a-z])|(?<![a-z])exp[\s_-]*(?:date|month|year|dt|m|y)(?![a-z])|계좌|(?<![a-z])account[\s_-]*(?:number|no(?![a-z])|num(?![a-z]))/.test(hints)
    || (isNumeric && /(?<![a-z])card(?![a-z])/.test(hints) && !/photo|post|news/.test(hints));
  const isIdentity = /주민|외국인\s*등록|운전\s*면허|여권\s*(?:번호)?|(?<![a-z])(?:rrn|ssn)(?![a-z])|(?<![a-z])passport[\s_-]*(?:number|no(?![a-z])|num(?![a-z]))?|(?<![a-z])driver[\s_-]*license/.test(hints)
    || /(?<![a-z])social[\s_-]+security[\s_-]+number(?![a-z])/.test(hints);
  return { isPassword, isPayment, isIdentity };
}

export function isDesignModeEditor(el) {
  const doc = el.ownerDocument;
  return doc?.designMode?.toLowerCase() === 'on' && el === (doc.body || doc.documentElement);
}

export function isValueControl(el) {
  const tag = String(el.tagName || '').toLowerCase();
  const getAttr = (name) => (typeof el?.getAttribute === 'function' ? el.getAttribute(name) : el?.[name]);
  if (tag === 'textarea' || tag === 'select') return true;
  if (tag === 'input') return !['button', 'submit', 'reset', 'image'].includes(String(getAttr('type') || '').toLowerCase());
  const editable = getAttr('contenteditable');
  if (editable === '' || editable === 'true' || editable === 'plaintext-only' || isDesignModeEditor(el)) return true;
  return ['textbox', 'searchbox'].includes(String(getAttr('role') || '').toLowerCase());
}

function ownSensitiveValueFlags(el, label) {
  const role = String(el.getAttribute?.('role') || '').toLowerCase();
  const tag = String(el.tagName || '').toLowerCase();
  if (!isValueControl(el) && tag !== 'meter' && tag !== 'progress' && !['slider', 'spinbutton', 'progressbar', 'meter'].includes(role)) {
    return { isPassword: false, isPayment: false, isIdentity: false };
  }
  const inputmode = (typeof el.getAttribute === 'function' ? el.getAttribute('inputmode') : '') || el.inputMode || el.inputmode || '';
  return sensitiveFieldFlags({
    type: (typeof el.getAttribute === 'function' ? el.getAttribute('type') : el.type) || '',
    autocomplete: (typeof el.getAttribute === 'function' ? el.getAttribute('autocomplete') : el.autocomplete) || '',
    name: (typeof el.getAttribute === 'function' ? el.getAttribute('name') : el.name) || '',
    id: el.id || '',
    placeholder: (typeof el.getAttribute === 'function' ? el.getAttribute('placeholder') : el.placeholder) || '',
    inputmode,
    label,
  });
}

function isSingleCharacterInput(el) {
  return String(el?.tagName || '').toLowerCase() === 'input'
    && el.getAttribute?.('maxlength') === '1'
    && ['', 'text', 'tel', 'number', 'password'].includes(String(el.getAttribute('type') || '').toLowerCase());
}

function isSensitiveInputGroup(el) {
  const isSeed = (candidate) => candidate !== el
    && isSingleCharacterInput(candidate)
    && ownSensitiveValueFlags(candidate, accessibleName(candidate, candidate.getAttribute('aria-label'), false)).isPassword;
  for (const direction of ['previousElementSibling', 'nextElementSibling']) {
    for (let sibling = el[direction]; isSingleCharacterInput(sibling); sibling = sibling[direction]) {
      if (isSeed(sibling)) return true;
    }
  }
  const groupSelector = 'fieldset, [role="group"], label';
  const group = el.closest?.(groupSelector);
  if (group) {
    for (const candidate of group.querySelectorAll('input[maxlength="1"]')) {
      if (candidate.closest(groupSelector) === group && isSeed(candidate)) return true;
    }
  }
  const labelIds = (el.getAttribute('aria-labelledby') || '').trim().split(/\s+/).filter(Boolean);
  if (labelIds.length) {
    const root = el.getRootNode?.() || el.ownerDocument;
    for (const candidate of root?.querySelectorAll('input[maxlength="1"][aria-labelledby]') || []) {
      const candidateIds = candidate.getAttribute('aria-labelledby').trim().split(/\s+/);
      if (labelIds.some((id) => candidateIds.includes(id)) && isSeed(candidate)) return true;
    }
  }
  return false;
}

export const SECRET_INPUT_ATTRIBUTE = 'data-agy-secret-input';
const storedSecretValues = null;

export function secretFieldIdentity(el) {
  if (!el || el.nodeType !== 1 || typeof el.getAttribute !== 'function') return null;
  const tag = String(el.tagName || '').toLowerCase();
  const id = el.id || el.getAttribute('id') || '';
  const name = el.getAttribute('name') || '';
  const ariaLabel = el.getAttribute('aria-label') || '';
  const placeholder = el.getAttribute('placeholder') || '';
  if (!id && !name && !ariaLabel && !placeholder) return null;
  return { tag, id, name, ariaLabel, placeholder };
}

function matchesSecretFieldIdentity(el, entry) {
  if (!el || el.nodeType !== 1 || !entry) return false;
  const tag = String(el.tagName || '').toLowerCase();
  if (entry.tag && entry.tag !== tag) return false;
  const id = el.id || el.getAttribute?.('id') || '';
  const name = el.getAttribute?.('name') || '';
  if (entry.id || entry.name) {
    if ((entry.id && id && entry.id !== id) || (entry.name && name && entry.name !== name)) return false;
    return Boolean((entry.id && entry.id === id) || (entry.name && entry.name === name));
  }
  const ariaLabel = el.getAttribute?.('aria-label') || '';
  const placeholder = el.getAttribute?.('placeholder') || '';
  if (entry.ariaLabel || entry.placeholder) {
    if (id || name) return false;
    if ((entry.ariaLabel && ariaLabel && entry.ariaLabel !== ariaLabel) || (entry.placeholder && placeholder && entry.placeholder !== placeholder)) return false;
    return Boolean((entry.ariaLabel && entry.ariaLabel === ariaLabel) || (entry.placeholder && placeholder && entry.placeholder === placeholder));
  }
  return false;
}

function matchesStoredSecret(el, value) {
  if (!storedSecretValues || typeof value !== 'string' || !value) return false;
  const id = el.id || el.getAttribute?.('id') || '';
  const name = el.getAttribute?.('name') || '';
  const ariaLabel = el.getAttribute?.('aria-label') || '';
  const placeholder = el.getAttribute?.('placeholder') || '';
  for (const entry of storedSecretValues) {
    if (typeof entry === 'string') {
      if (value.length >= 4 && entry === value) return true;
      continue;
    }
    if (!entry || entry.value !== value) continue;
    if (entry.id || entry.name || entry.ariaLabel || entry.placeholder) {
      if (matchesSecretFieldIdentity(el, entry)) return true;
      continue;
    }
    if (!id && !name && !ariaLabel && !placeholder && value.length >= SECRET_VALUE_MIN_LENGTH) return true;
  }
  return false;
}

export function sensitiveValueFlags(el, label) {
  const flags = ownSensitiveValueFlags(el, label);
  if (!flags.isPassword && isSingleCharacterInput(el) && isSensitiveInputGroup(el)) flags.isPassword = true;
  if (el.hasAttribute?.(SECRET_INPUT_ATTRIBUTE) ||
      matchesStoredSecret(el, isEmbeddedValueControl(el) ? el.value : el.isContentEditable ? el.textContent : undefined)) {
    flags.isSecret = true;
  }
  return flags;
}

export function isSensitiveValue(flags) {
  return Boolean(flags?.isPassword || flags?.isPayment || flags?.isIdentity || flags?.isSecret);
}

export function isActionControl(el) {
  if (!el || el.nodeType !== 1) return false;
  const tag = String(el.tagName || '').toLowerCase();
  const type = String((typeof el.getAttribute === 'function' ? el.getAttribute('type') : el.type) || '').toLowerCase();
  const role = String((typeof el.getAttribute === 'function' ? el.getAttribute('role') : el.role) || '').toLowerCase();
  if (['button', 'summary'].includes(tag)) return true;
  if (tag === 'input' && ['button', 'submit', 'reset', 'image', 'file'].includes(type)) return true;
  return ['button', 'menuitem', 'tab', 'switch'].includes(role);
}

function sensitiveControlFlags(el) {
  if (!el || el.nodeType !== 1) return null;
  const tag = String(el.tagName || '').toLowerCase();
  const role = String((typeof el.getAttribute === 'function' ? el.getAttribute('role') : el.role) || '').toLowerCase();
  if (!isValueControl(el) && tag !== 'meter' && tag !== 'progress' && !['slider', 'spinbutton', 'progressbar', 'meter'].includes(role)) {
    return null;
  }
  const ariaLabel = typeof el.getAttribute === 'function' ? (el.getAttribute('aria-label') || '') : '';
  const flags = sensitiveValueFlags(el, accessibleName(el, ariaLabel));
  return isSensitiveValue(flags) ? flags : null;
}

export function isSensitiveValueControl(el) {
  return Boolean(sensitiveControlFlags(el));
}

export function isEditableElement(el) {
  if (!el || el.nodeType !== 1) return false;
  const editable = typeof el.getAttribute === 'function' ? el.getAttribute('contenteditable') : el.contenteditable;
  return editable === '' || editable === 'true' || editable === 'plaintext-only' || isDesignModeEditor(el);
}

export function sensitiveTextAncestorFlags(node, respectActionControl = false) {
  const action = respectActionControl && isActionControl(node);
  for (let cur = parentNodeOf(node); cur; cur = parentNodeOf(cur)) {
    if (cur.nodeType !== 1) continue;
    const flags = sensitiveControlFlags(cur);
    if (flags && (!action || isEditableElement(cur))) return flags;
  }
  return null;
}

export function hasInheritedSensitiveAncestor(node) {
  return Boolean(sensitiveTextAncestorFlags(node, true));
}

export function maskingHelpersSource(secretValues) {
  const fns = [
    hiddenStyle, parentNodeOf, childNodesOf, closedDetailsSummary, visibleChildNodesOf, insideClosedDetails, hasLayoutBox,
    stripPrivateUse, asText, skippedTag, svgTitle, computedStyleOf, pseudoTextOf, hiddenElement, skippedElement, visibilityHidden,
    isEmbeddedValueControl, flatTextOf, nameContentOf, nameTextOf, nodeLabel, labelScope, accessibleName, accessibleNameOf,
    sensitiveFieldFlags, isDesignModeEditor, isEditableElement, isValueControl, isActionControl, ownSensitiveValueFlags,
    isSingleCharacterInput, isSensitiveInputGroup, secretFieldIdentity, matchesSecretFieldIdentity, matchesStoredSecret,
    sensitiveValueFlags, isSensitiveValue, sensitiveControlFlags, isSensitiveValueControl, sensitiveTextAncestorFlags,
    hasInheritedSensitiveAncestor, hasSensitivePlainTextKeyword, maskSensitiveText, maskSensitivePlainText,
    redactSensitiveBodyText, consumeDateTimeWithTz,
    isExemptDateTimeValue, hasLongDigitRun, maskSelectValue, maskSelectOptionLabel,
  ];
  return [
    `const SECRET_INPUT_ATTRIBUTE = ${JSON.stringify(SECRET_INPUT_ATTRIBUTE)};`,
    `const SENSITIVE_LATIN_KEYWORDS = ${JSON.stringify(SENSITIVE_LATIN_KEYWORDS)};`,
    `const SENSITIVE_KOREAN_VALUE_KEYWORDS = ${JSON.stringify(SENSITIVE_KOREAN_VALUE_KEYWORDS)};`,
    `const SENSITIVE_CJK_KEYWORDS = ${JSON.stringify(SENSITIVE_CJK_KEYWORDS)};`,
    `const SENSITIVE_PLAIN_TEXT_KEYWORDS = ${JSON.stringify(SENSITIVE_PLAIN_TEXT_KEYWORDS)};`,
    `const QUOTED_SENSITIVE_VALUE = ${JSON.stringify(QUOTED_SENSITIVE_VALUE)};`,
    `const SENSITIVE_BODY_SEPARATED_RE = ${SENSITIVE_BODY_SEPARATED_RE};`,
    `const SENSITIVE_BODY_SPACED_RE = ${SENSITIVE_BODY_SPACED_RE};`,
    `const SECRET_VALUE_MIN_LENGTH = ${JSON.stringify(SECRET_VALUE_MIN_LENGTH)};`,
    `const DATE_PART_RE = ${DATE_PART_RE};`,
    `const TIME_PART_RE = ${TIME_PART_RE};`,
    `const TIMEZONE_PART_RE = ${TIMEZONE_PART_RE};`,
    `const RANGE_SEP_RE = ${RANGE_SEP_RE};`,
    `const storedSecretValues = ${secretValues.length ? JSON.stringify(secretValues) : 'null'};`,
    fns.map((fn) => fn.toString()).join('\n'),
  ].join('\n');
}
