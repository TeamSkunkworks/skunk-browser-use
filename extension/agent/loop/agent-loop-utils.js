import { publicPageUrl } from '../page-tools.js';

const SCHEDULED_ALLOWED_RISK_KINDS = new Set([
  'new_origin', 'history_navigation', 'javascript', 'site_tool', 'drag',
  'dialog', 'press_key', 'press_enter', 'upload', 'close_tab',
]);

export function isScheduledRiskAllowed(kind) {
  return SCHEDULED_ALLOWED_RISK_KINDS.has(kind);
}

export const PAGE_UNCONTROLLABLE = '이 페이지에서는 조작할 수 없습니다';
export const PAGE_UNREADABLE = '페이지를 읽지 못했습니다';

const UNCONTROLLABLE_URL = /^(?:chrome(?:-untrusted|-extension|-error)?|edge|devtools|view-source|brave|opera|vivaldi):/i;
const DEBUGGER_DENIED = /cannot access (?:a |an )?[\w-]+:\/\/|cannot attach to this target|cannot access contents of (?:the )?(?:url|page)|extensions gallery cannot be scripted/i;
export const MISSING_TAB = /찾을 수 없습니다|Tab not found|No tab/i;

export function isUncontrollableUrl(url) {
  return UNCONTROLLABLE_URL.test(String(url || '').trim());
}

export function pageControlFailureReason(url, error) {
  const message = String(error?.message || error || '');
  if (MISSING_TAB.test(message)) return message;
  if (isUncontrollableUrl(url) || DEBUGGER_DENIED.test(message)) {
    return PAGE_UNCONTROLLABLE;
  }
  return PAGE_UNREADABLE;
}

const STALL_EXEMPT = new Set([
  'scroll',
  'hover',
  'list_tabs',
  'read_console',
  'read_network',
  'snapshot',
  'find',
  'read',
  'extract_table',
  'wait',
  'find_search',
  'list_tools',
  'get_read_result',
  'read_file',
  'list_dir',
  'system_info',
]);

export function applyUnchangedStallStep({ exactChanged, actionKey, unchangedStreak, seenActionKeys }) {
  const seen = Array.isArray(seenActionKeys) ? seenActionKeys : [];
  const revisited = seen.includes(actionKey);
  if (exactChanged && seen.length > 0 && !revisited) {
    return {
      unchangedStreak: 1,
      seenActionKeys: [...seen, actionKey],
      resetStreak: true,
    };
  }
  return {
    unchangedStreak: unchangedStreak + 1,
    seenActionKeys: revisited ? seen : [...seen, actionKey],
    resetStreak: false,
  };
}

export function nextRepeatState(state, signature, exactSignature = signature) {
  const previousSignature = state?.previousSignature || '';
  const previousExactSignature = state?.previousExactSignature || previousSignature;
  const lastActionType = state?.lastActionType || '';
  const lastActionRef = state?.lastActionRef || '';
  const lastActionYielded = Boolean(state?.lastActionYielded);
  const actionKey = `${lastActionType} ${lastActionRef}`;
  const exactChanged = Boolean(previousExactSignature && exactSignature !== previousExactSignature);
  let streakAction = state?.streakAction || '';
  let unchangedStreak = state?.unchangedStreak || 0;
  let seenActionKeys = Array.isArray(state?.seenActionKeys) ? state.seenActionKeys : [];
  let repeatNote = '';
  if (previousSignature && signature === previousSignature && lastActionType && !STALL_EXEMPT.has(lastActionType) && !lastActionYielded) {
    const step = applyUnchangedStallStep({ exactChanged, actionKey, unchangedStreak, seenActionKeys });
    streakAction = step.resetStreak || unchangedStreak === 0 || streakAction === actionKey ? actionKey : '';
    unchangedStreak = step.unchangedStreak;
    seenActionKeys = step.seenActionKeys;
    if (unchangedStreak >= 2) {
      const ref = lastActionRef ? ` ref ${lastActionRef}` : '';
      repeatNote = streakAction
        ? `The last action (${lastActionType}${ref}) did not change the page. It was repeated ${unchangedStreak} times. Choose a different action such as scroll, find, click_at, another ref, or done.`
        : `The last ${unchangedStreak} actions did not change the page. Choose a different action such as scroll, find, click_at, another ref, or done.`;
    }
  } else if (!previousSignature || signature !== previousSignature) {
    unchangedStreak = 0;
    streakAction = '';
    seenActionKeys = [];
  }
  return {
    previousSignature: signature,
    previousExactSignature: exactSignature,
    lastActionType,
    lastActionRef,
    streakAction,
    seenActionKeys,
    unchangedStreak,
    repeatNote,
  };
}

function doneObjectText(value) {
  try {
    return JSON.stringify(value) || '';
  } catch {
    return '';
  }
}

export function extractDoneAnswer(action, resultSchema) {
  const candidates = [action?.message, action?.answer, action?.text, action?.result];
  if (!resultSchema) {
    const text = candidates.find((raw) => typeof raw === 'string' && raw.trim());
    if (text) return text.trim();
    const object = candidates.find((raw) => raw !== null && typeof raw === 'object');
    return object ? doneObjectText(object) : '';
  }
  for (const raw of candidates) {
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
    if (raw !== null && typeof raw === 'object') {
      const text = doneObjectText(raw);
      if (text) return text;
    }
  }
  return '';
}

function runResultText(value, fallback) {
  if (typeof value === 'string' && value) return value;
  if (value !== null && typeof value === 'object') return doneObjectText(value) || fallback;
  return fallback;
}

export function describeRunResult(result) {
  const metrics = result?.metrics || null;
  if (result?.success) {
    return {
      ok: true,
      outcome: 'done',
      text: runResultText(result.message, '목표를 성공적으로 완수했습니다.'),
      ...(result.notice ? { notice: result.notice } : {}),
      ...(result.structured !== undefined ? { structured: result.structured } : {}),
      metrics,
    };
  }
  return {
    ok: false,
    outcome: result?.outcome || 'error',
    text: runResultText(result?.reason, '작업이 중단되었습니다.'),
    metrics,
  };
}

const ALLOWED_SCHEMES = new Set(['http:', 'https:', 'chrome:', 'about:', 'file:']);

export function invalidUrlReason(rawUrl) {
  const match = typeof rawUrl === 'string' && rawUrl.trim().match(/^([a-zA-Z][a-zA-Z0-9+.-]*):(.*)$/);
  const scheme = match && match[1].toLowerCase() + ':';
  return scheme && !/^\d+(?:[\/?#]|$)/.test(match[2]) && !ALLOWED_SCHEMES.has(scheme)
    ? `url scheme ${scheme} is not allowed`
    : 'bad_url';
}

function isLoopback(host) {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

function hasValidHost(hostname, { allowSingleLabel = false } = {}) {
  if (!hostname) return false;
  if (isLoopback(hostname)) return true;
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(hostname)) {
    const parts = hostname.split('.').map(Number);
    return parts.every((p) => p >= 0 && p <= 255);
  }
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    return true;
  }
  if (hostname.includes('.')) {
    return !hostname.startsWith('.') && !hostname.endsWith('.') && !hostname.includes('..');
  }
  return Boolean(allowSingleLabel && /^[a-zA-Z0-9](?:[a-zA-Z0-9_-]*[a-zA-Z0-9])?$/.test(hostname));
}

export function normalizeUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  let target = trimmed;
  let hasExplicitHttp = false;
  if (target.startsWith('//')) {
    if (target.startsWith('///')) return null;
    let realHost;
    try {
      realHost = new URL(`https:${target}`).hostname;
    } catch {
      return null;
    }
    if (!realHost) return null;
    target = (isLoopback(realHost) ? 'http:' : 'https:') + target;
  } else {
    const schemeMatch = target.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):(.*)$/);
    if (schemeMatch && !/^\d+(?:[\/?#]|$)/.test(schemeMatch[2])) {
      const scheme = schemeMatch[1].toLowerCase() + ':';
      if (!ALLOWED_SCHEMES.has(scheme)) return null;
      if (scheme === 'http:' || scheme === 'https:') {
        hasExplicitHttp = true;
      }
    } else {
      if (/^[\\\/#?]/.test(target)) return null;

      const hostPart = target.startsWith('[')
        ? (target.slice(0, target.indexOf(']') + 1) || '')
        : target.split(/[:\/?#\\]/)[0];
      if (!hostPart) return null;

      target = (isLoopback(hostPart) ? 'http://' : 'https://') + target;
    }
  }

  try {
    const parsed = new URL(target);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      if (parsed.username || parsed.password) return null;
      if (!hasValidHost(parsed.hostname, { allowSingleLabel: hasExplicitHttp })) return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

export class RunTimeLimitError extends Error {
  constructor() {
    super('최대 실행 시간을 초과했습니다.');
  }
}

export class RunStoppedError extends Error {
  constructor() {
    super('작업이 중지되었습니다.');
  }
}

export function isRunTermination(err) {
  return err instanceof RunTimeLimitError || err instanceof RunStoppedError;
}

export function urlsEqualIgnoreHash(a, b) {
  if (!a || !b) return false;
  try {
    const urlA = new URL(a);
    const urlB = new URL(b);
    urlA.hash = '';
    urlB.hash = '';
    return urlA.href === urlB.href;
  } catch {
    return String(a).split('#')[0] === String(b).split('#')[0];
  }
}

const URL_OR_QUERY_HOST_IN_TEXT = /(?:\b(?:[a-z][a-z\d+.-]*:\/\/[^\s"'`<>()[\]{}]*|(?:localhost|(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)+[a-z\d](?:[a-z\d-]*[a-z\d])?)(?::\d+)?(?:\/[^\s"'`<>()[\]{}?#]*)?[?#][^\s"'`<>()[\]{}]*)|(?<![^\s"'`<>()[\]{}])\/[^\s"'`<>()[\]{}?#]+[?#][^\s"'`<>()[\]{}]*)/gi;

export function redactUrlsInText(value) {
  if (typeof value !== 'string') return value;
  return value.replace(URL_OR_QUERY_HOST_IN_TEXT, (match) => {
    const trimmed = match.replace(/[.,;:!?]+$/, '');
    const suffix = match.slice(trimmed.length);
    return `${publicPageUrl(trimmed)}${suffix}`;
  });
}
