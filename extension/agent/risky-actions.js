import { sensitiveFieldFlags } from './dom-snapshot.js';
import { publicPageUrl } from './page-tools.js';

const HOST_PATTERN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const RISKY_CLICK_NAME_PATTERN = /결제|삭제|발송|(?<![a-z])(?:pay|payment|checkout|purchase|delete|send)(?![a-z])/i;

function normalizeHostToken(raw) {
  const token = String(raw ?? '').trim().toLowerCase();
  if (!token) return '';
  let host = token;
  if (/[^\x00-\x7f]/.test(host) && !/[\s/:?#@*]/.test(host)) {
    try {
      host = new URL(`https://${host}`).hostname;
    } catch (_) {}
  }
  if (/[\s/:?#@*]/.test(host) || !HOST_PATTERN.test(host)) return '';
  return host;
}

export function parseAllowedHosts(text) {
  const hosts = [];
  for (const raw of String(text ?? '').split(/[\s,]+/)) {
    if (!raw) continue;
    const host = normalizeHostToken(raw);
    if (!host) {
      throw new Error(`호스트 "${raw}" 형식이 올바르지 않습니다. 도메인만 적어 주세요 (예: example.com).`);
    }
    if (!hosts.includes(host)) hosts.push(host);
  }
  return hosts;
}

export function normalizeAllowedHosts(input) {
  const items = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(/[\s,]+/)
      : [];
  const hosts = [];
  for (const raw of items) {
    const host = normalizeHostToken(raw);
    if (host && !hosts.includes(host)) hosts.push(host);
  }
  return hosts;
}

export function originKeyOf(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  try {
    const url = new URL(rawUrl);
    if (url.origin && url.origin !== 'null') return url.origin.toLowerCase();
    return `${url.protocol}//${url.pathname}`.toLowerCase();
  } catch (_) {
    return '';
  }
}

export function hostDisplayOf(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '(알 수 없음)';
  try {
    const url = new URL(rawUrl);
    if (url.host) return url.host.toLowerCase();
    if (url.protocol === 'file:') return '로컬 파일 (file://)';
    return url.protocol ? `${url.protocol}//${url.pathname}` : rawUrl;
  } catch (_) {
    return rawUrl;
  }
}

export function elementTargetName(targetElement) {
  if (!targetElement || typeof targetElement !== 'object') return '';
  return String(
    targetElement.ariaLabel
    || targetElement.label
    || targetElement.placeholder
    || targetElement.text
    || targetElement.name
    || ''
  ).replace(/\s+/g, ' ').trim();
}

export function isRiskyClickName(name) {
  return RISKY_CLICK_NAME_PATTERN.test(String(name || ''));
}

export function createRiskyState({ allowedHosts = [], initialUrl = '' } = {}) {
  const normalizedHosts = normalizeAllowedHosts(allowedHosts);
  const confirmedOrigins = new Set();
  if (normalizedHosts.length === 0) {
    const initialOrigin = originKeyOf(initialUrl);
    if (initialOrigin && initialOrigin !== 'about://blank') {
      confirmedOrigins.add(initialOrigin);
    }
  }
  return {
    allowedHosts: new Set(normalizedHosts),
    confirmedOrigins,
  };
}

export function recordInitialOrigin(state, initialUrl) {
  if (!state || state.allowedHosts.size > 0) return;
  const initialOrigin = originKeyOf(initialUrl);
  if (initialOrigin && initialOrigin !== 'about://blank') {
    state.confirmedOrigins.add(initialOrigin);
  }
}

export function markRiskyAllowed(state, risky) {
  if (!state || !risky) return;
  if (risky.kind === 'new_origin' && risky.originKey) {
    state.confirmedOrigins.add(risky.originKey);
  }
}

export function classifyRiskyAction({
  action,
  targetElement,
  currentUrl = '',
  state,
  preExistingTabIds,
  openedTabIds,
  scheduledTabId = null,
  targetTabId = null,
  closingTab = null,
  normalizeUrl,
}) {
  const actionType = action?.action?.toLowerCase();
  if (!actionType) return null;

  if (actionType === 'navigate' || actionType === 'new_tab') {
    const dest = typeof normalizeUrl === 'function' ? normalizeUrl(action.url) : action.url;
    if (!dest) return null;
    const destOrigin = originKeyOf(dest);
    const currentOrigin = originKeyOf(currentUrl);
    if (destOrigin && currentOrigin && destOrigin === currentOrigin) return null;
    if (destOrigin && state?.confirmedOrigins?.has(destOrigin)) return null;
    let destHostname = '';
    let isWebScheme = false;
    try {
      const parsed = new URL(dest);
      destHostname = parsed.hostname.toLowerCase();
      isWebScheme = parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch (_) {}
    if (state?.allowedHosts?.size > 0 && isWebScheme && destHostname && state.allowedHosts.has(destHostname)) {
      return null;
    }
    return {
      kind: 'new_origin',
      action: actionType,
      actionLabel: actionType === 'new_tab' ? '새 탭에서 새 출처로 이동' : '새 출처로 이동',
      targetHost: hostDisplayOf(dest),
      detail: publicPageUrl(dest),
      originKey: destOrigin,
    };
  }

  if (actionType === 'type' || actionType === 'form_input') {
    if (!targetElement) return null;
    const flags = targetElement.flags && typeof targetElement.flags === 'object'
      ? targetElement.flags
      : sensitiveFieldFlags({
          type: targetElement.type,
          name: targetElement.name,
          placeholder: targetElement.placeholder,
          label: elementTargetName(targetElement),
        });
    if (flags.isPayment || flags.isIdentity) {
      const actionLabel = flags.isPayment && flags.isIdentity
        ? '결제·신원 정보 입력'
        : flags.isPayment
          ? '결제 정보 입력'
          : '신원 정보 입력';
      return {
        kind: flags.isPayment ? 'payment_input' : 'identity_input',
        action: actionType,
        actionLabel,
        targetHost: hostDisplayOf(currentUrl),
        detail: elementTargetName(targetElement) || (action.ref ? `ref ${action.ref}` : ''),
      };
    }
    return null;
  }

  if (actionType === 'click' || actionType === 'double_click') {
    if (!targetElement) return null;
    const candidates = [
      targetElement.ariaLabel,
      targetElement.label,
      targetElement.placeholder,
      targetElement.text,
      targetElement.name,
    ].filter(Boolean).map((value) => String(value).replace(/\s+/g, ' ').trim());
    if (candidates.some((text) => isRiskyClickName(text))) {
      const targetName = elementTargetName(targetElement);
      return {
        kind: 'risky_click',
        action: actionType,
        actionLabel: '위험 동작 클릭',
        targetHost: hostDisplayOf(currentUrl),
        detail: targetName || (action.ref ? `ref ${action.ref}` : ''),
      };
    }
    return null;
  }

  if (actionType === 'upload') {
    const files = [];
    if (Array.isArray(action.files)) files.push(...action.files.filter(Boolean));
    if (action.path || action.text) files.push(action.path || action.text);
    return {
      kind: 'upload',
      action: 'upload',
      actionLabel: '파일 업로드',
      targetHost: hostDisplayOf(currentUrl),
      detail: files.join(', ') || (action.ref ? `ref ${action.ref}` : ''),
    };
  }

  if (actionType === 'close_tab') {
    const closingId = Number(action.tabId) || targetTabId;
    if (!closingId) return null;
    const isPreExisting = Boolean(preExistingTabIds?.has(closingId))
      && !openedTabIds?.has(closingId)
      && closingId !== scheduledTabId;
    if (!isPreExisting) return null;
    const closingUrl = closingTab?.url || (closingId === targetTabId ? currentUrl : '');
    const closingTitle = closingTab?.title ? String(closingTab.title).trim() : '';
    return {
      kind: 'close_tab',
      action: 'close_tab',
      actionLabel: '기존 탭 닫기',
      targetHost: hostDisplayOf(closingUrl),
      detail: closingTitle ? `${closingTitle} (#${closingId})` : `탭 #${closingId}`,
    };
  }

  return null;
}
