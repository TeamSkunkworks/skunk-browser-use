import { activationKeyName } from './cdp/cdp-key-utils.js';
import { sensitiveFieldFlags } from './snapshot/dom-snapshot.js';
import { clipText, publicPageUrl } from './page-tools.js';
import { clickNameSkeletons, mixesLatinWithCyrillicOrGreek } from '../shared/confusables.js';
import { t } from '../shared/i18n.js';
import { captchaKindOfHost } from './captcha/captcha-detection.js';


const HOST_PATTERN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const RISKY_CLICK_NAME_PATTERN = /결제|삭제|발송|전송|구매|주문|송금|이체|환불|해지|탈퇴|지불|납부|출금|충전|입금|지우기|비우기|폐기|구독\s*취소|계정\s*비활성화|(?<![a-z])(?:paypal|pay(?:s|ing|ment|ments)?|checkout|purchas(?:e|es|ed|ing)|buy|orders?|transfers?|refunds?|withdraw(?:s|al|als|ing|n)?|deactivat(?:e|es|ed|ing|ion|ions)|revok(?:e|es|ed|ing)|eras(?:e|es|ed|ing)|empty\s+(?:the\s+)?trash|move\s+(?:\w+\s+)?to\s+(?:the\s+)?trash|terminat(?:e|es|ed|ing)\s+(?:my\s+|your\s+|the\s+)?accounts?|close\s+(?:my\s+|your\s+|the\s+)?accounts?|cancel\s+(?:my\s+|your\s+|the\s+)?(?:orders?|subscriptions?|membership)|unsubscribe(?:s|d)?|remove(?:s|d)?|delet(?:e|es|ed|ing|ion|ions)|(?:re)?send(?:s|ing)?)(?![a-z])/i;
const INVISIBLE_NAME_CHARS = /\p{Default_Ignorable_Code_Point}/gu;
const BIDI_CONTROLS = /\p{Bidi_Control}/u;
const POINT_TARGET_FIELDS = ['tag', 'role', 'ariaLabel', 'text', 'name', 'placeholder', 'resolvedHref', 'resolvedFormAction'];

function pressedActivationKey(action) {
  return action?.action?.toLowerCase() === 'press_key' ? activationKeyName(action.key) : '';
}

export function isSpaceKeyPress(action) {
  return pressedActivationKey(action) === ' ';
}

export function isActivationKeyPress(action) {
  return Boolean(pressedActivationKey(action));
}

function normalizeHostToken(raw) {
  let host = String(raw ?? '').trim().toLowerCase();
  if (!host || /[\s/\\:?#@*%]/.test(host)) return '';
  if (/[^\x00-\x7f]/.test(host)) {
    try {
      host = new URL(`https://${host}`).hostname;
    } catch {
      return '';
    }
  }
  host = host.replace(/\.$/, '');
  return HOST_PATTERN.test(host) ? host : '';
}

export function parseAllowedHosts(text) {
  const hosts = [];
  for (const raw of String(text ?? '').split(/[\s,]+/)) {
    if (!raw) continue;
    const host = normalizeHostToken(raw);
    if (!host) {
      throw new Error(t('risk.invalidHost', { host: raw }));
    }
    if (!hosts.includes(host)) hosts.push(host);
  }
  return hosts;
}

export function resolveConfirmRiskyActions(value) {
  return value !== false;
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
    return `${url.protocol}//${url.host}${url.pathname}`.toLowerCase();
  } catch {
    return '';
  }
}

export function hostDisplayOf(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return t('risk.unknownHost');
  try {
    const url = new URL(rawUrl);
    if (url.host) return url.host.toLowerCase();
    if (url.protocol === 'file:') return t('risk.localFile');
    return url.protocol ? `${url.protocol}//${url.pathname}` : rawUrl;
  } catch {
    return rawUrl;
  }
}

function targetSourceOf(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return t('risk.unknownHost');
  try {
    const url = new URL(rawUrl);
    if (url.origin && url.origin !== 'null') return url.origin.toLowerCase();
    if (url.protocol === 'file:') return t('risk.localFileSource');
    return url.protocol || t('risk.unknownHost');
  } catch {
    return t('risk.unknownHost');
  }
}

export function normalizeHostname(hostname) {
  return String(hostname ?? '').toLowerCase().replace(/\.+$/, '');
}

function isCaptchaCheckboxElement(el) {
  if (!el || typeof el !== 'object') return false;
  const isCheckbox = el.role === 'checkbox' || (el.tag === 'input' && el.type === 'checkbox');
  if (!isCheckbox) return false;
  return Boolean((el.captchaKind && el.captchaKind !== 'text') || captchaKindOfHost(el.sourceOrigin));
}

function elementTargetName(targetElement) {
  if (!targetElement || typeof targetElement !== 'object') return '';
  return String(
    targetElement.ariaLabel
    || targetElement.placeholder
    || targetElement.text
    || targetElement.name
    || ''
  ).replace(/\s+/g, ' ').trim();
}

function normalizeRiskyName(name) {
  return String(name ?? '').normalize('NFKC').replace(INVISIBLE_NAME_CHARS, '');
}

function isRiskyClickName(name) {
  if (BIDI_CONTROLS.test(String(name ?? ''))) return true;
  const normalized = normalizeRiskyName(name);
  if (mixesLatinWithCyrillicOrGreek(normalized)) return true;
  const candidates = [normalized, ...clickNameSkeletons(normalized)];
  const matchesRiskyName = (text) => RISKY_CLICK_NAME_PATTERN.test(text.replace(/([a-z])([A-Z])/g, '$1 $2'));
  return candidates.some(matchesRiskyName);
}

export function isSamePointTarget(before, after) {
  if (!before?.activationBackendNodeId || before.activationBackendNodeId !== after?.activationBackendNodeId
    || before.frameId !== after.frameId || before.sessionId !== after.sessionId) return false;
  return POINT_TARGET_FIELDS.every((field) => String(before[field] ?? '') === String(after[field] ?? ''));
}

export function createRiskyState({ allowedHosts = [], confirmedOrigins = [], initialUrl = '' } = {}) {
  const normalizedHosts = normalizeAllowedHosts(allowedHosts);
  const confirmed = new Set(
    (Array.isArray(confirmedOrigins) ? confirmedOrigins : [])
      .map((origin) => originKeyOf(origin) || String(origin || '').trim().toLowerCase())
      .filter(Boolean),
  );
  if (normalizedHosts.length === 0) {
    const initialOrigin = originKeyOf(initialUrl);
    if (initialOrigin && initialOrigin !== 'about://blank') {
      confirmed.add(initialOrigin);
    }
  }
  return {
    allowedHosts: new Set(normalizedHosts),
    confirmedOrigins: confirmed,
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

function checkOriginChange(destUrl, currentUrl, state) {
  if (!destUrl) return null;
  const destOrigin = originKeyOf(destUrl);
  const currentOrigin = originKeyOf(currentUrl);
  if (destOrigin && currentOrigin && destOrigin === currentOrigin) return null;
  if (destOrigin && state?.confirmedOrigins?.has(destOrigin)) return null;
  let destHostname = '';
  let isWebScheme = false;
  try {
    const parsed = new URL(destUrl);
    destHostname = normalizeHostname(parsed.hostname);
    isWebScheme = parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {}
  if (state?.allowedHosts?.size > 0 && isWebScheme && destHostname && state.allowedHosts.has(destHostname)) {
    return null;
  }
  return {
    destOrigin,
    targetHost: hostDisplayOf(destUrl),
    hostname: isWebScheme ? destHostname : '',
    detail: publicPageUrl(destUrl),
  };
}

function safeLinkHref(href, base) {
  if (typeof href !== 'string' || !href) return '';
  try {
    const { protocol, href: resolved } = new URL(href, base || undefined);
    return protocol === 'http:' || protocol === 'https:' || protocol === 'file:' ? resolved : '';
  } catch {
    return '';
  }
}

const LINK_CLICK_ACTIONS = new Set(['click', 'double_click', 'click_at', 'right_click']);

function usesRefTarget(actionType, action) {
  return actionType !== 'click_at' && action?.ref !== undefined && action?.ref !== null && action?.ref !== '';
}

function linkDestinationUrls(action, { targetElement, inspectedElement, currentUrl, normalizeUrl, focusedDestination }) {
  const actionType = action?.action?.toLowerCase();
  if (actionType === 'navigate' || actionType === 'new_tab') {
    return [typeof normalizeUrl === 'function' ? normalizeUrl(action.url) : action.url];
  }
  if (actionType === 'observe_origin') return [action.url];
  if (actionType === 'type' && Boolean(action.press_enter)) return [safeLinkHref(targetElement?.enterFormAction)];
  if (isActivationKeyPress(action)) return [safeLinkHref(focusedDestination)];
  if (!LINK_CLICK_ACTIONS.has(actionType)) return [];
  const hasRef = usesRefTarget(actionType, action);
  const element = hasRef ? targetElement : inspectedElement;
  if (!element) return [];
  const resolvedHref = typeof element.resolvedHref === 'string'
    ? safeLinkHref(element.resolvedHref)
    : safeLinkHref(element.href, currentUrl);
  return [resolvedHref, safeLinkHref(element.resolvedFormAction)];
}

export function crossOriginDestinationUrls(action, { targetElement = null, inspectedElement = null, currentUrl = '', normalizeUrl, focusedDestination = null } = {}) {
  const currentOrigin = originKeyOf(currentUrl);
  return linkDestinationUrls(action, { targetElement, inspectedElement, currentUrl, normalizeUrl, focusedDestination })
    .filter((url) => originKeyOf(url) && originKeyOf(url) !== currentOrigin);
}

export function classifyRiskyAction({
  action,
  targetElement,
  inspectedElement = null,
  currentUrl = '',
  state,
  preExistingTabIds,
  openedTabIds,
  scheduledTabId = null,
  targetTabId = null,
  closingTab = null,
  secretCount = 0,
  normalizeUrl,
}) {
  const actionType = action?.action?.toLowerCase();
  if (!actionType) return null;

  if (actionType === 'navigate' || actionType === 'new_tab' || actionType === 'observe_origin') {
    const dest = actionType === 'observe_origin' ? action.url : (typeof normalizeUrl === 'function' ? normalizeUrl(action.url) : action.url);
    const originCheck = checkOriginChange(dest, currentUrl, state);
    if (!originCheck) return null;
    return {
      kind: 'new_origin',
      action: actionType,
      actionLabel: actionType === 'observe_origin'
        ? t('risk.label.observeOrigin')
        : actionType === 'new_tab'
          ? t('risk.label.newTabOrigin')
          : t('risk.label.newOrigin'),
      targetHost: originCheck.targetHost,
      hostname: originCheck.hostname,
      detail: originCheck.detail,
      originKey: originCheck.destOrigin,
    };
  }

  if (actionType === 'history') {
    const go = String(action?.go || '').toLowerCase();
    if (go === 'back' || go === 'forward') {
      return {
        kind: 'history_navigation',
        action: 'history',
        actionLabel: go === 'back' ? t('risk.label.historyBack') : t('risk.label.historyForward'),
        targetHost: hostDisplayOf(currentUrl),
        detail: `history ${go}`,
      };
    }
    return null;
  }

  if (actionType === 'javascript') {
    if (secretCount > 0) return null;
    const script = String(action?.code || action?.script || action?.text || '');
    const code = script.replace(/\s+/g, ' ').trim();
    return {
      kind: 'javascript',
      action: 'javascript',
      actionLabel: t('risk.label.javascript'),
      targetHost: hostDisplayOf(currentUrl),
      detail: clipText(code, 80),
      reviewDetails: {
        targetSource: targetSourceOf(currentUrl),
        script,
      },
    };
  }
  if (actionType === 'call_tool') {
    const tool = String(action.tool || action.text || '');
    return {
      kind: 'site_tool',
      action: 'call_tool',
      actionLabel: t('risk.label.siteTool'),
      targetHost: hostDisplayOf(currentUrl),
      detail: clipText(tool.trim(), 80),
      reviewDetails: {
        targetSource: targetSourceOf(currentUrl),
        tool,
        hasArgs: Object.hasOwn(action, 'args'),
        args: action.args,
      },
    };
  }

  if (actionType === 'drag'
      || (actionType === 'dialog' && action.accept === true)
      || isActivationKeyPress(action)) {
    return {
      kind: actionType,
      action: actionType,
      actionLabel: actionType === 'drag'
        ? t('risk.label.drag')
        : actionType === 'dialog'
          ? t('risk.label.dialog')
          : t('risk.label.pressKey'),
      targetHost: hostDisplayOf(currentUrl),
      detail: actionType === 'drag'
        ? t('risk.detail.target', { target: action.toRef ? `ref ${action.toRef}` : `${action.toX}, ${action.toY}` })
        : actionType === 'press_key'
          ? action.key
          : '',
    };
  }
  if (actionType === 'type' || actionType === 'form_input') {
    if (!targetElement) {
      return { kind: 'unverified_input', action: actionType, actionLabel: t('risk.label.unverifiedInput'), targetHost: hostDisplayOf(currentUrl), detail: `ref ${action.ref}` };
    }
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
        ? t('risk.label.paymentIdentityInput')
        : flags.isPayment
          ? t('risk.label.paymentInput')
          : t('risk.label.identityInput');
      return {
        kind: flags.isPayment ? 'payment_input' : 'identity_input',
        action: actionType,
        actionLabel,
        targetHost: hostDisplayOf(currentUrl),
        detail: elementTargetName(targetElement) || (action.ref ? `ref ${action.ref}` : ''),
      };
    }
    if (actionType === 'type' && Boolean(action.press_enter)) {
      return {
        kind: 'press_enter',
        action: actionType,
        actionLabel: t('risk.label.pressEnter'),
        targetHost: hostDisplayOf(currentUrl),
        detail: elementTargetName(targetElement) || (action.ref ? `ref ${action.ref}` : ''),
      };
    }
    return null;
  }

  if (actionType === 'click' || actionType === 'double_click' || actionType === 'click_at' || actionType === 'right_click') {
    const hasRef = usesRefTarget(actionType, action);
    const el = hasRef ? targetElement : inspectedElement;
    if (hasRef && !targetElement) {
      return { kind: 'unverified_click', action: actionType, actionLabel: t('risk.label.unverifiedClick'), targetHost: hostDisplayOf(currentUrl), detail: `ref ${action.ref}` };
    }
    if (!hasRef && !inspectedElement) {
      const coords = action?.x != null && action?.y != null ? `${action.x}, ${action.y}` : '';
      return {
        kind: 'unverified_click',
        action: actionType,
        actionLabel: t('risk.label.coordinateClick'),
        targetHost: hostDisplayOf(currentUrl),
        detail: coords,
      };
    }
    const resolvedHref = typeof el.resolvedHref === 'string' ? safeLinkHref(el.resolvedHref) : safeLinkHref(el.href, currentUrl);
    const crossOriginLink = resolvedHref ? checkOriginChange(resolvedHref, currentUrl, state) : null;
    const resolvedFormAction = safeLinkHref(el.resolvedFormAction);
    const crossOriginForm = resolvedFormAction ? checkOriginChange(resolvedFormAction, currentUrl, state) : null;
    const candidates = [
      el.ariaLabel,
      el.placeholder,
      el.text,
      el.name,
    ].map((value) => String(value ?? '')).filter((value) => value.trim() || BIDI_CONTROLS.test(value));
    if (candidates.some((text) => isRiskyClickName(text))) {
      const targetName = elementTargetName(el);
      return {
        kind: 'risky_click',
        action: actionType,
        actionLabel: t('risk.label.riskyClick'),
        targetHost: (crossOriginForm || crossOriginLink)?.targetHost || hostDisplayOf(currentUrl),
        hostname: (crossOriginForm || crossOriginLink)?.hostname,
        detail: targetName || (hasRef ? `ref ${action.ref}` : ''),
      };
    }
    if (crossOriginForm && (actionType === 'click' || actionType === 'double_click' || actionType === 'click_at')) {
      return {
        kind: 'new_origin',
        action: actionType,
        actionLabel: t('risk.label.newOriginForm'),
        targetHost: crossOriginForm.targetHost,
        hostname: crossOriginForm.hostname,
        detail: crossOriginForm.detail,
        originKey: crossOriginForm.destOrigin,
      };
    }
    if (crossOriginLink && (actionType === 'click' || actionType === 'double_click' || actionType === 'click_at')) {
      return {
        kind: 'new_origin',
        action: actionType,
        actionLabel: t('risk.label.newOriginLink'),
        targetHost: crossOriginLink.targetHost,
        hostname: crossOriginLink.hostname,
        detail: crossOriginLink.detail,
        originKey: crossOriginLink.destOrigin,
      };
    }
    if (isCaptchaCheckboxElement(el)) return null;
    if (candidates.length === 0) {
      return {
        kind: 'unverified_click',
        action: actionType,
        actionLabel: t('risk.label.unnamedClick'),
        targetHost: hostDisplayOf(currentUrl),
        detail: hasRef ? `ref ${action.ref}` : `${action.x}, ${action.y}`,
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
      actionLabel: t('risk.label.upload'),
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
      actionLabel: t('risk.label.closeTab'),
      targetHost: hostDisplayOf(closingUrl),
      detail: closingTitle ? `${closingTitle} (#${closingId})` : t('risk.detail.tab', { tabId: closingId }),
    };
  }

  return null;
}
