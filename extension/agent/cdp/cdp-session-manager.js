import { closeLatePdfStream, formatDownloadDetail, recordDownloadEvent } from './cdp-download.js';
import { formatConsoleRow, formatNetworkRow } from './cdp-formatters.js';
import { ignoreError, ignoreErrorAsync } from '../../shared/ignore-error.js';
import { capTextOnce, clipText, DIALOG_MESSAGE_CAP, redactNetUrl } from '../page-tools.js';
import { EARLY_MCP_ACTIVATION_GUARD } from '../page-scripts/mcp-activation.js';
import { maskSensitivePlainText, redactSensitiveBodyText } from '../snapshot/snapshot-masking.js';
import { mcpGoalHostAllowed } from '../../mcp/mcp-policy.js';
import { createSecretVault } from '../../settings/secret-values.js';

export function logIgnored(error) {
  console.debug('CDP command ignored:', error?.message || error);
}

const DIALOG_EXEMPT_METHODS = new Set(['Page.handleJavaScriptDialog', 'Target.getTargetInfo']);

const LONG_LIVED_REQUEST_TYPES = new Set(['EventSource', 'WebSocket', 'Ping']);
const OOPIF_NETWORK_RESOURCE_TYPES = new Set(['Document', 'XHR', 'Fetch', 'EventSource', 'WebSocket']);
const FRAME_TARGET_TYPES = new Set(['iframe', 'page']);
const WORKER_TARGET_TYPES = new Set(['worker', 'service_worker']);
const AUTO_ATTACH_TARGET_FILTER = [
  { type: 'iframe', exclude: false },
  { type: 'page', exclude: false },
  { type: 'worker', exclude: false },
  { type: 'service_worker', exclude: false },
  { exclude: true },
];

export function isFrameTargetType(type) {
  return FRAME_TARGET_TYPES.has(type);
}

function isWorkerTargetType(type) {
  return WORKER_TARGET_TYPES.has(type);
}

function shouldTrackChildNetworkType(source, childSession, type) {
  if (!source?.sessionId || !isFrameTargetType(childSession?.type)) return true;
  return OOPIF_NETWORK_RESOURCE_TYPES.has(type);
}

function networkRequestKey(sessionId, requestId) {
  if (!requestId) return '';
  return sessionId ? `${sessionId}:${requestId}` : requestId;
}
function executionContextPrefix(sessionId) {
  return `${sessionId || ''}\0`;
}

function executionContextKey(sessionId, contextId) {
  return `${executionContextPrefix(sessionId)}${contextId}`;
}

const SETTLE_STALE_REQUEST_MS = 1000;
const DISCARDED_REQUEST_LIMIT = 1024;
export const FRAME_READ_TIMEOUT_MS = 1500;

export function requestBlocksSettle(request, { since = 0, now = Date.now(), staleMs = SETTLE_STALE_REQUEST_MS } = {}) {
  if (!request || request.worker || LONG_LIVED_REQUEST_TYPES.has(request.type)) return false;
  if (request.startedAt < since) return false;
  return request.type === 'Document' || now - request.startedAt < staleMs;
}

export function frameUrlKey(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return String(url || '');
  }
}

export function webOriginOf(value) {
  if (typeof value !== 'string' || !value) return '';
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : '';
  } catch {
    return '';
  }
}

const CONSOLE_PREVIEW_LIMIT = 10;
const CONSOLE_PREVIEW_DEPTH = 2;
const CONSOLE_COLLECTION_SUBTYPES = new Set(['map', 'set', 'weakmap', 'weakset']);
const CONSOLE_PREVIEW_SUBTYPES = new Set(['array', 'map', 'set', 'weakmap', 'weakset', 'promise']);
const CONSOLE_STACK_LIMIT = 5;
const CONSOLE_LINE_LIMIT = 500;
const CONSOLE_MIN_STACK_BUDGET = 220;
const CONSOLE_STACK_FN_LIMIT = 40;
const CONSOLE_STACK_URL_LIMIT = 60;

function formatConsolePrimitive(obj) {
  if (!obj || typeof obj !== 'object') return '';
  if (obj.type === 'undefined') return 'undefined';
  if (obj.subtype === 'null') return 'null';
  if (Object.prototype.hasOwnProperty.call(obj, 'value')) return String(obj.value);
  if (obj.unserializableValue != null) return String(obj.unserializableValue);
  return obj.description || obj.className || obj.type || '';
}

function shouldUseConsolePreview(obj) {
  if (!obj || typeof obj !== 'object') return false;
  if (obj.type === 'function') return false;
  return !obj.subtype || CONSOLE_PREVIEW_SUBTYPES.has(obj.subtype);
}

function formatPreviewProp(prop, depth) {
  if (!prop || typeof prop !== 'object') return '';
  if (
    prop.valuePreview
    && depth < CONSOLE_PREVIEW_DEPTH
    && shouldUseConsolePreview(prop)
    && shouldUseConsolePreview(prop.valuePreview)
  ) {
    return formatObjectPreview(prop.valuePreview, depth + 1);
  }
  if (prop.type === 'undefined') return 'undefined';
  if (prop.subtype === 'null') return 'null';
  if (prop.type === 'function') return 'ƒ';
  if (prop.type === 'accessor') return '(...)';
  if (prop.type === 'string') return JSON.stringify(prop.value ?? '');
  if (CONSOLE_COLLECTION_SUBTYPES.has(prop.subtype)) {
    return prop.value || prop.description || prop.subtype;
  }
  if (prop.value != null) return String(prop.value);
  return prop.description || prop.valuePreview?.description || prop.subtype || prop.type || '';
}

function formatObjectPreview(preview, depth = 0) {
  if (!preview || typeof preview !== 'object') return '';
  if (!shouldUseConsolePreview(preview)) {
    return preview.description || preview.value || preview.className || preview.subtype || preview.type || '';
  }
  if (Array.isArray(preview.entries)) {
    const entries = preview.entries.slice(0, CONSOLE_PREVIEW_LIMIT).map((entry) => {
      const valueText = formatObjectPreview(entry?.value, depth + 1);
      if (!entry?.key) return valueText;
      return `${formatObjectPreview(entry.key, depth + 1)} => ${valueText}`;
    });
    if (preview.overflow || preview.entries.length > CONSOLE_PREVIEW_LIMIT) entries.push('...');
    const prefix = preview.description ? `${preview.description} ` : '';
    return `${prefix}{${entries.join(', ')}}`;
  }
  if (CONSOLE_COLLECTION_SUBTYPES.has(preview.subtype)) {
    return preview.description || preview.value || preview.className || preview.subtype || '';
  }
  if (!Array.isArray(preview.properties)) {
    if (preview.type === 'string') return JSON.stringify(preview.value ?? '');
    return formatConsolePrimitive(preview);
  }
  const props = preview.properties;
  if (preview.subtype === 'array') {
    const items = props.slice(0, CONSOLE_PREVIEW_LIMIT).map((prop) => (
      /^\d+$/.test(prop.name) ? formatPreviewProp(prop, depth) : `${prop.name}: ${formatPreviewProp(prop, depth)}`
    ));
    if (preview.overflow || props.length > CONSOLE_PREVIEW_LIMIT) items.push('...');
    return `[${items.join(', ')}]`;
  }
  if (props.length === 0 && !preview.overflow) {
    return preview.description && preview.description !== 'Object' ? preview.description : '{}';
  }
  const items = props.slice(0, CONSOLE_PREVIEW_LIMIT).map((prop) => `${prop.name}: ${formatPreviewProp(prop, depth)}`);
  if (preview.overflow || props.length > CONSOLE_PREVIEW_LIMIT) items.push('...');
  return `{${items.join(', ')}}`;
}

function formatConsoleArg(arg) {
  if (!arg || typeof arg !== 'object') return '';
  if (arg.type === 'undefined') return 'undefined';
  if (arg.subtype === 'null') return 'null';
  if (Object.prototype.hasOwnProperty.call(arg, 'value')) return String(arg.value);
  if (arg.unserializableValue != null) return String(arg.unserializableValue);
  if (arg.preview && shouldUseConsolePreview(arg) && shouldUseConsolePreview(arg.preview)) {
    return formatObjectPreview(arg.preview, 0);
  }
  return arg.description || arg.className || arg.type || '';
}

function formatConsoleNumberArg(arg, parseFn) {
  if (!arg || arg.type === 'symbol') return 'NaN';
  const raw = Object.prototype.hasOwnProperty.call(arg, 'value')
    ? arg.value
    : (arg.unserializableValue ?? arg.description);
  const num = parseFn(raw);
  return Number.isNaN(num) ? 'NaN' : String(num);
}

function formatConsoleArgs(args) {
  if (!Array.isArray(args) || args.length === 0) return '';
  const first = args[0];
  if (args.length > 1 && first?.type === 'string' && typeof first.value === 'string' && /%[sdifoOc%]/.test(first.value)) {
    let argIdx = 1;
    const formatted = first.value.replace(/%([sdifoOc%])/g, (match, spec) => {
      if (spec === '%') return '%';
      if (argIdx >= args.length) return match;
      const arg = args[argIdx++];
      if (spec === 'c') return '';
      if (spec === 'd' || spec === 'i') return formatConsoleNumberArg(arg, (raw) => Number.parseInt(raw, 10));
      if (spec === 'f') return formatConsoleNumberArg(arg, (raw) => Number.parseFloat(raw));
      return formatConsoleArg(arg);
    });
    const rest = args.slice(argIdx).map(formatConsoleArg);
    return (formatted ? [formatted, ...rest] : rest).join(' ');
  }
  return args.map(formatConsoleArg).join(' ');
}

function formatConsoleText(text, redact) {
  const masked = redact(text);
  const singleLine = masked.replace(/[\r\n]+/g, ' ');
  return singleLine === masked ? masked : redact(singleLine);
}

function formatConsoleStack(stackTrace, budget, redact) {
  const frames = stackTrace?.callFrames;
  if (!Array.isArray(frames) || frames.length === 0) return '';
  const shown = [];
  let used = 0;
  const maxFrames = Math.min(frames.length, CONSOLE_STACK_LIMIT);
  for (let i = 0; i < maxFrames; i += 1) {
    const frame = frames[i];
    const fn = clipText(formatConsoleText(String(frame?.functionName || '(anonymous)'), redact), CONSOLE_STACK_FN_LIMIT);
    const url = frame?.url ? clipText(redactNetUrl(frame.url, redact), CONSOLE_STACK_URL_LIMIT) : '<anonymous>';
    const line = Number.isFinite(frame?.lineNumber) ? frame.lineNumber + 1 : 0;
    const col = Number.isFinite(frame?.columnNumber) ? frame.columnNumber + 1 : 0;
    const entry = `at ${fn} (${url}:${line}:${col})`;
    const remaining = frames.length - (i + 1);
    const suffix = remaining > 0 ? ` +${remaining} more` : '';
    const nextUsed = used + (shown.length > 0 ? 1 : 0) + entry.length;
    if (nextUsed + suffix.length > budget) break;
    shown.push(entry);
    used = nextUsed;
  }
  const remaining = frames.length - shown.length;
  if (remaining > 0) shown.push(`+${remaining} more`);
  return shown.join(' ');
}

const targetGuards = new WeakMap();

function guardedTarget(target, assertActive) {
  if (assertActive) targetGuards.set(target, assertActive);
  return target;
}

export function childTarget(target, sessionId) {
  return guardedTarget({ tabId: target.tabId, sessionId }, targetGuards.get(target));
}

export class CdpSessionManager {
  #redactVaultText = (text) => this.secretVault.redact(text);

  constructor() {
    this.secretVault = createSecretVault([]);
    this.session = null;
    this.mainDocumentRevision = 0;
    this.commandTimeoutMs = 60000;
    this._boundEvent = null;
    this.temporaryFrameSessions = new WeakMap();
    this._boundDetach = null;
  }

  assertTargetActive(target) {
    targetGuards.get(target)?.();
  }

  invalidateSnapshot() {}

  retainSameOriginStoredSecrets() {}

  async enableMcpNavigation() {}

  async clearRefs() {}

  resetSessionState() {
    this.storedSecretsByTab = new Map();
    this.pendingDialogs = new Map();
    this._manualPendingDialog = null;
    this.pendingDialogTarget = null;
    this.popupTabs = new Set();
    this.attachedPopupTabs = new Set();
    this.popupTabUrls = new Map();
    this.consoleLogs = [];
    this.frameExecutionContexts = new Set();
    this.executionContextOrigins = new Map();
    this.retiredExecutionContexts = new Set();
    this.networkLogs = [];
    this.networkRowLoaders = new WeakMap();
    this.webSocketRequests = new WeakMap();
    this.documentRequestSessions = new Map();
    this.mainDocumentLoaderId = null;
    this.mainDocumentRevision++;
    this.downloads = [];
    this.childSessions = new Map();
    this.pendingRequests = new Map();
    this.discardedRequestIds = new Set();
    this.inflight = 0;
    this.lastNetAt = 0;
    this.slowSettleTabId = null;
    this._dialogWaiters = new Set();
    this.dragIntercept = null;
    this._crashWaiters = new Set();
    this.sessionCrashed = false;
  }

  retireExecutionContext(id) {
    this.retiredExecutionContexts.add(id);
    if (this.retiredExecutionContexts.size > 1024) {
      this.retiredExecutionContexts.delete(this.retiredExecutionContexts.values().next().value);
    }
  }
  clearExecutionContextsForSession(sessionId) {
    const prefix = executionContextPrefix(sessionId);
    for (const key of this.frameExecutionContexts) {
      if (!key.startsWith(prefix)) continue;
      this.frameExecutionContexts.delete(key);
      this.retireExecutionContext(key);
    }
    for (const key of this.executionContextOrigins.keys()) {
      if (key.startsWith(prefix)) this.executionContextOrigins.delete(key);
    }
  }

  pushConsole(level, text, sourceOrigin = '') {
    const redact = this.#redactVaultText;
    const line = clipText(formatConsoleText(String(text || ''), redact), CONSOLE_LINE_LIMIT);
    this.consoleLogs.push({
      level: formatConsoleText(String(level || 'log'), redact),
      text: line,
      ...(webOriginOf(sourceOrigin) ? { sourceOrigin: webOriginOf(sourceOrigin) } : {}),
    });
    if (this.consoleLogs.length > 80) this.consoleLogs.shift();
  }

  pushNetwork(entry) {
    const row = {
      method: String(entry?.method || ''),
      url: String(entry?.url || ''),
      status: entry?.status ?? '',
      ...(entry?.sourceOrigin ? { sourceOrigin: webOriginOf(entry.sourceOrigin) } : {}),
    };
    this.networkLogs.push(row);
    if (this.networkLogs.length > 80) this.networkLogs.shift();
    return row;
  }

  recordWebSocketEvent(source, method, params) {
    const key = networkRequestKey(source.sessionId, params?.requestId);
    if (!key) return;
    if (method === 'Network.webSocketCreated') {
      const row = this.pushNetwork({ method: 'WS', url: redactNetUrl(params.url || '', this.#redactVaultText) });
      this.webSocketRequests.set(row, key);
      this.networkRowLoaders.set(row, this.mainDocumentLoaderId);
      return;
    }
    const row = this.networkLogs.findLast((entry) => this.webSocketRequests.get(entry) === key);
    if (row && method === 'Network.webSocketHandshakeResponseReceived') row.status = params?.response?.status ?? '';
    if (row && method === 'Network.webSocketFrameError') row.status = 'failed';
    if (row && method === 'Network.webSocketClosed' && row.status !== 'failed') row.closed = true;
  }

  isDuplicateChildDocumentRequest(sessionId, isWorker, params) {
    if (isWorker || params?.type !== 'Document' || !params?.requestId) return false;
    const owner = this.documentRequestSessions?.get(params.requestId);
    return owner !== undefined && owner !== (sessionId || '');
  }

  noteRequestStart(requestId, type, row, { worker = false, sessionId = '' } = {}) {
    if (!this.pendingRequests) this.pendingRequests = new Map();
    if (requestId && this.pendingRequests.has(requestId)) {
      this.pendingRequests.get(requestId).row = row;
      return;
    }
    const now = Date.now();
    const kind = String(type || '');
    this.pendingRequests.set(requestId || `anon:${this.pendingRequests.size}:${now}`, {
      startedAt: now,
      type: kind,
      row,
      worker: Boolean(worker),
      sessionId,
    });
    this.inflight = this.pendingRequests.size;
    if (kind === 'Document') this.slowSettleTabId = null;
    if (!worker && !LONG_LIVED_REQUEST_TYPES.has(kind)) this.lastNetAt = now;
  }

  noteRequestDone(requestId) {
    if (!this.pendingRequests) this.pendingRequests = new Map();
    const request = requestId ? this.pendingRequests.get(requestId) : null;
    if (request) this.pendingRequests.delete(requestId);
    this.inflight = this.pendingRequests.size;
    if (!request?.worker && !LONG_LIVED_REQUEST_TYPES.has(request?.type)) this.lastNetAt = Date.now();
  }

  #discardRequest(requestKey) {
    if (!requestKey) return;
    const discarded = this.discardedRequestIds;
    discarded.add(requestKey);
    if (discarded.size > DISCARDED_REQUEST_LIMIT) {
      discarded.delete(discarded.values().next().value);
    }
  }

  clearSessionRequests(sessionId) {
    if (!sessionId) return;
    const prefix = `${sessionId}:`;
    for (const [key, request] of this.pendingRequests || []) {
      if (request.sessionId === sessionId || key.startsWith(prefix)) {
        this.pendingRequests.delete(key);
      }
    }
    for (const key of this.discardedRequestIds || []) {
      if (key.startsWith(prefix)) this.discardedRequestIds.delete(key);
    }
    this.inflight = this.pendingRequests?.size || 0;
  }

  blockingRequestCount(options) {
    let count = 0;
    for (const request of this.pendingRequests?.values() || []) {
      if (requestBlocksSettle(request, options)) count += 1;
    }
    return count;
  }

  consoleDetail() {
    const lines = this.consoleLogs.slice(-40).map(formatConsoleRow);
    return lines.join('\n') || '(empty)';
  }

  networkDetail() {
    const lines = this.networkLogs.slice(-40).map(formatNetworkRow);
    return lines.join('\n') || '(empty)';
  }

  downloadDetail() {
    return formatDownloadDetail(this.downloads);
  }

  frameUrlKey(url) {
    return frameUrlKey(url);
  }

  findChildSession(url, options = {}) {
    if (!this.childSessions) return null;
    const except = options.except;
    const available = [];
    for (const child of this.childSessions.values()) {
      if (!isFrameTargetType(child.type)) continue;
      if (except?.has(child.sessionId)) continue;
      available.push(child);
    }
    if (!url) return null;
    const exact = available.find((child) => child.url === url);
    if (exact) return exact;
    const want = this.frameUrlKey(url);
    const keyed = [];
    for (const child of available) {
      if (child.url && this.frameUrlKey(child.url) === want) keyed.push(child);
    }
    if (keyed.length !== 1) return null;
    if (except?.has(keyed[0].sessionId)) return null;
    return keyed[0];
  }

  async beginSession(tabId, { dialogScopeError, assertActive } = {}) {
    if (typeof chrome === 'undefined' || !chrome.debugger) {
      throw new Error('chrome.debugger API not available');
    }
    const token = (this.sessionEpoch = (this.sessionEpoch || 0) + 1);
    if (this.session?.tabId === tabId) {
      this.session.token = token;
      this.session.dialogScopeError = dialogScopeError;
      this.session.target = guardedTarget({ tabId }, assertActive);
      return token;
    }

    await this.endSession();
    if (this.sessionDetach) await this.sessionDetach;
    assertActive?.();
    const target = guardedTarget({ tabId }, assertActive);
    let abandoned = false;
    try {
      await this.invokeDebugger(async () => {
        assertActive?.();
        await chrome.debugger.attach(target, '1.3');
        if (abandoned) await ignoreErrorAsync(() => chrome.debugger.detach(target));
      }, 'attach');
    } catch (err) {
      abandoned = true;
      const msg = String(err?.message || err);
      if (!/already/i.test(msg)) throw err;
      throw new Error(`다른 확장이나 도구가 이 탭을 제어하고 있어 디버거를 연결할 수 없습니다: ${msg}`);
    }
    try {
      assertActive?.();
    } catch (error) {
      await ignoreErrorAsync(() => this.invokeDebugger(() => chrome.debugger.detach(target), 'detach'));
      throw error;
    }
    const session = { tabId, target, token, dialogScopeError };
    this.session = session;
    this.onSessionChange?.(tabId, true);
    this.resetSessionState();

    if (chrome.debugger.onEvent?.addListener) {
      this._boundEvent = (source, method, params) => this.#onDebuggerEvent(session, source, method, params);
      chrome.debugger.onEvent.addListener(this._boundEvent);
    }
    if (chrome.debugger.onDetach?.addListener) {
      this._boundDetach = (source) => {
        if (!source) return;
        if (source.tabId === tabId) {
          this.noteExternalDetach(tabId);
          return;
        }
        this.forgetPopupTab(source.tabId);
      };
      chrome.debugger.onDetach.addListener(this._boundDetach);
    }
    if (typeof chrome !== 'undefined' && chrome.tabs?.onCreated?.addListener) {
      this._boundTabCreated = (tab) => {
        if (!tab || !Number.isInteger(tab.id)) return;
        if (this.session !== session) return;
        try {
          targetGuards.get(session.target)?.();
        } catch {
          return;
        }
        if (tab.openerTabId === tabId || this.popupTabs?.has(tab.openerTabId)) {
          if (session.mcpNavigation && (session.mcpActivationScopes || session.mcpNavigation.pendingBlockedPopups > 0)) {
            if (session.mcpNavigation.pendingBlockedPopups > 0) session.mcpNavigation.pendingBlockedPopups -= 1;
            else session.mcpNavigation.blocked++;
            if (typeof chrome !== 'undefined' && typeof chrome.tabs?.remove === 'function') {
              void ignoreErrorAsync(() => chrome.tabs.remove(tab.id));
              return;
            }
          }
          const initialUrl = tab.url || tab.pendingUrl || '';
          if (initialUrl) this.popupTabUrls?.set(tab.id, initialUrl);
          void this.attachPopupTab(tab.id, tabId, session);
        }
      };
      chrome.tabs.onCreated.addListener(this._boundTabCreated);
    }
    if (typeof chrome !== 'undefined' && chrome.tabs?.onRemoved?.addListener) {
      this._boundTabRemoved = (removedTabId) => {
        this.storedSecretsByTab?.delete(removedTabId);
        this.forgetPopupTab(removedTabId);
      };
      chrome.tabs.onRemoved.addListener(this._boundTabRemoved);
    }

    try {
      await this.sendCommand(target, 'Page.enable').catch(logIgnored);
      assertActive?.();
      await this.sendCommand(target, 'Page.addScriptToEvaluateOnNewDocument', {
        source: EARLY_MCP_ACTIVATION_GUARD,
        worldName: 'agy-browser-use',
      }).catch(logIgnored);
      assertActive?.();
      await this.sendCommand(target, 'Runtime.enable').catch(logIgnored);
      assertActive?.();
      await this.sendCommand(target, 'Network.enable').catch(logIgnored);
      assertActive?.();
      await this.sendCommand(target, 'Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
        filter: AUTO_ATTACH_TARGET_FILTER,
      }).catch(logIgnored);
      assertActive?.();
      return token;
    } catch (error) {
      await ignoreErrorAsync(() => this.endSession(token));
      throw error;
    }
  }

  #onDebuggerEvent(session, source, method, params) {
    const { tabId } = session;
    if (!source) return;
    const isMainTab = source.tabId === tabId;
    const isPopupTab = !isMainTab && Boolean(this.popupTabs?.has(source.tabId));
    if (!isMainTab && !isPopupTab) return;
    if (method === 'Page.downloadWillBegin' || method === 'Page.downloadProgress') {
      if (isMainTab || this.attachedPopupTabs.has(source.tabId)) {
        recordDownloadEvent(this.downloads, method, params, this.#redactVaultText);
      }
      return;
    }
    if ((isMainTab || isPopupTab) && method === 'Fetch.requestPaused' && session.mcpNavigation) {
      const policy = session.mcpNavigation;
      const allowed = params.resourceType === 'Document' && mcpGoalHostAllowed(params.request?.url, policy.hosts);
      if (!allowed) policy.blocked++;
      const { requestId } = params;
      const command = allowed ? 'Fetch.continueRequest' : 'Fetch.failRequest';
      const options = allowed ? { requestId } : { requestId, errorReason: 'BlockedByClient' };
      this.sendCommand(source, command, options, this.commandTimeoutMs, { allowDuringDialog: true }).catch(logIgnored);
      return;
    }
    if (method === 'Page.windowOpen' && session.mcpNavigation && session.mcpActivationScopes) {
      session.mcpNavigation.blocked++;
      session.mcpNavigation.pendingBlockedPopups = (session.mcpNavigation.pendingBlockedPopups || 0) + 1;
      return;
    }
    if (method === 'Inspector.targetCrashed') {
      if (isPopupTab) {
        this.clearPendingDialog({ tabId: source.tabId });
        return;
      }
      if (!source.sessionId) {
        this.sessionCrashed = true;
        this.discardedRequestIds.clear();
        this.clearPendingDialog();
        for (const waiter of this._crashWaiters) {
          ignoreError(() => { waiter.reject(); });
        }
        return;
      }
      for (const waiter of this._crashWaiters) {
        if (waiter.sessionId === source.sessionId) {
          ignoreError(() => { waiter.reject(); });
        }
      }
      return;
    }
    if (method === 'Page.javascriptDialogOpening') {
      const dialog = params ? { ...params } : { type: 'alert', message: '' };
      if (source.sessionId) dialog.sessionId = source.sessionId;
      if (isPopupTab) {
        dialog.tabId = source.tabId;
        dialog.url = params?.url || this.popupTabUrls?.get(source.tabId) || '';
      }
      const dialogTarget = source.sessionId
        ? { tabId: source.tabId, sessionId: source.sessionId }
        : { tabId: source.tabId };
      const key = this.dialogTargetKey(dialogTarget);
      this._manualPendingDialog = null;
      this.pendingDialogs.delete(key);
      const entry = { target: dialogTarget, dialog, url: params?.url };
      this.pendingDialogs.set(key, entry);
      this.pendingDialogTarget = dialogTarget;
      for (const waiter of this._dialogWaiters) {
        ignoreError(() => { waiter(entry); });
      }
      return;
    }
    if (method === 'Page.javascriptDialogClosed') {
      this.clearPendingDialog({ tabId: source.tabId, sessionId: source.sessionId || '' });
      return;
    }
    if (method === 'Page.frameNavigated' && source.sessionId && params?.frame) {
      const childSession = this.childSessions.get(source.sessionId);
      if (isFrameTargetType(childSession?.type) && (!childSession.frameId || childSession.frameId === params.frame.id)) {
        childSession.frameId = params.frame.id || childSession.frameId;
        childSession.url = params.frame.url || '';
      }
    }
    if (method === 'Page.frameNavigated' && !source.sessionId && params?.frame && !params.frame.parentId) {
      this.retainSameOriginStoredSecrets(source.tabId, params.frame.url);
    }
    if (!isMainTab) return;
    if (method === 'Inspector.targetReloadedAfterCrash' && !source.sessionId) {
      this.sessionCrashed = false;
      return;
    }
    if (method === 'Page.frameNavigated' && !source.sessionId && params?.frame && !params.frame.parentId) {
      this.mainDocumentRevision++;
      this.sessionCrashed = false;
      this.invalidateSnapshot(tabId);
      const loaderId = params.frame.loaderId || '';
      this.mainDocumentLoaderId = loaderId;
      this.documentRequestSessions?.clear();
      this.consoleLogs.length = 0;
      this.networkLogs = this.networkLogs.filter((row) => loaderId && this.networkRowLoaders.get(row) === loaderId);
      for (const [requestId, { row }] of this.pendingRequests) {
        if (!loaderId || this.networkRowLoaders.get(row) !== loaderId) {
          this.pendingRequests.delete(requestId);
          this.#discardRequest(requestId);
        }
      }
      this.inflight = this.pendingRequests.size;
      this.lastNetAt = Date.now();
      return;
    }
    if (method === 'Runtime.executionContextCreated') {
      const context = params?.context;
      if (context?.id != null) {
        const key = executionContextKey(source.sessionId, context.id);
        this.retiredExecutionContexts.delete(key);
        this.executionContextOrigins.set(key, webOriginOf(context.origin));
        if (context.auxData?.frameId) this.frameExecutionContexts.add(key);
      }
      return;
    }
    if (method === 'Runtime.executionContextDestroyed') {
      const key = executionContextKey(source.sessionId, params?.executionContextId);
      this.executionContextOrigins.delete(key);
      if (this.frameExecutionContexts.delete(key)) this.retireExecutionContext(key);
      return;
    }
    if (method === 'Runtime.executionContextsCleared') {
      this.clearExecutionContextsForSession(source.sessionId);
      return;
    }
    if (method === 'Runtime.consoleAPICalled' || method === 'Runtime.exceptionThrown') {
      const childSession = source.sessionId ? this.childSessions.get(source.sessionId) : null;
      if (source.sessionId && childSession?.type !== 'service_worker' && childSession?.documentLoaderId !== this.mainDocumentLoaderId) return;
      const contextId = method === 'Runtime.consoleAPICalled'
        ? params?.executionContextId : params?.exceptionDetails?.executionContextId;
      const contextKey = executionContextKey(source.sessionId, contextId);
      if (this.retiredExecutionContexts.has(contextKey)) return;
      const sourceOrigin = this.executionContextOrigins.get(contextKey);
      if (!sourceOrigin && !isWorkerTargetType(childSession?.type)) return;
      if (method === 'Runtime.consoleAPICalled') {
        const type = params?.type || 'log';
        const rawText = formatConsoleArgs(params?.args);
        const includeStack = type === 'trace' || type === 'assert';
        if (includeStack && params?.stackTrace?.callFrames?.length) {
          const maxTextLen = CONSOLE_LINE_LIMIT - CONSOLE_MIN_STACK_BUDGET - 1;
          const text = clipText(formatConsoleText(rawText, this.#redactVaultText), maxTextLen);
          const stackBudget = text ? CONSOLE_LINE_LIMIT - text.length - 1 : CONSOLE_LINE_LIMIT;
          const stack = formatConsoleStack(params.stackTrace, stackBudget, this.#redactVaultText);
          this.pushConsole(type, [text, stack].filter(Boolean).join(' '), sourceOrigin);
        } else {
          this.pushConsole(type, rawText, sourceOrigin);
        }
      } else {
        const details = params?.exceptionDetails || {};
        const exception = details.exception || {};
        this.pushConsole('error', exception.description || String(exception.value ?? '') || details.text || 'exception', sourceOrigin);
      }
      return;
    }
    if (method === 'Input.dragIntercepted') {
      this.dragIntercept = { sessionId: source.sessionId || '', data: params?.data };
      return;
    }
    if (method === 'Network.webSocketCreated' || method === 'Network.webSocketHandshakeResponseReceived'
      || method === 'Network.webSocketFrameError' || method === 'Network.webSocketClosed') {
      const child = source.sessionId && this.childSessions.get(source.sessionId);
      if (source.sessionId && child?.type !== 'service_worker' && child?.documentLoaderId !== this.mainDocumentLoaderId) return;
      this.recordWebSocketEvent(source, method, params);
      return;
    }
    if (method === 'Network.requestWillBeSent') {
      const requestKey = networkRequestKey(source.sessionId, params?.requestId);
      if (this.discardedRequestIds.has(requestKey)) return;
      const childSession = source.sessionId ? this.childSessions.get(source.sessionId) : null;
      if (source.sessionId && childSession?.type !== 'service_worker' && childSession?.documentLoaderId !== this.mainDocumentLoaderId) return;
      if (!shouldTrackChildNetworkType(source, childSession, params?.type)) {
        this.#discardRequest(requestKey);
        return;
      }
      const isWorker = isWorkerTargetType(childSession?.type);
      const url = redactNetUrl(params?.request?.url || '', this.#redactVaultText);
      const sourceOrigin = webOriginOf(params?.documentURL) || webOriginOf(childSession?.url);
      if (params?.type === 'Document') {
        if (this.isDuplicateChildDocumentRequest(source.sessionId, isWorker, params)) {
          this.#discardRequest(requestKey);
          return;
        }
        if (!isWorker && params?.requestId) {
          if (!this.documentRequestSessions) this.documentRequestSessions = new Map();
          this.documentRequestSessions.set(params.requestId, source.sessionId || '');
        }
      }
      const redirect = params?.redirectResponse;
      if (redirect) {
        const previous = this.pendingRequests?.get(requestKey)?.row;
        if (previous && this.networkLogs.includes(previous)) {
          previous.status = redirect.status || previous.status;
          previous.redirectTo = url;
        }
      }
      const row = this.pushNetwork({
        method: params?.request?.method || 'GET',
        url,
        status: '',
        sourceOrigin,
      });
      if (!source.sessionId && params?.loaderId) this.networkRowLoaders.set(row, params.loaderId);
      this.noteRequestStart(requestKey, params?.type, row, {
        worker: isWorker,
        sessionId: source.sessionId || '',
      });
      return;
    }
    if (method === 'Network.responseReceived') {
      const requestKey = networkRequestKey(source.sessionId, params?.requestId);
      if (this.discardedRequestIds.has(requestKey)) return;
      const childSession = source.sessionId ? this.childSessions.get(source.sessionId) : null;
      if (source.sessionId && childSession?.type !== 'service_worker' && childSession?.documentLoaderId !== this.mainDocumentLoaderId) return;
      if (!this.pendingRequests?.has(requestKey) && !shouldTrackChildNetworkType(source, childSession, params?.type)) {
        this.#discardRequest(requestKey);
        return;
      }
      const isWorker = isWorkerTargetType(childSession?.type);
      const url = redactNetUrl(params?.response?.url || '', this.#redactVaultText);
      const sourceOrigin = webOriginOf(params?.documentURL) || webOriginOf(childSession?.url);
      const status = params?.response?.status || '';
      const row = this.pendingRequests?.get(requestKey)?.row;
      if (row && this.networkLogs.includes(row)) row.status = status;
      else if (row || this.mainDocumentLoaderId === null || isWorker ||
        (!source.sessionId && params?.loaderId && params.loaderId === this.mainDocumentLoaderId)) {
        if (this.isDuplicateChildDocumentRequest(source.sessionId, isWorker, params)) return;
        const responseRow = this.pushNetwork({ method: '', url, status, sourceOrigin });
        if (!source.sessionId && params?.loaderId) this.networkRowLoaders.set(responseRow, params.loaderId);
      }
      return;
    }
    if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
      const requestKey = networkRequestKey(source.sessionId, params?.requestId);
      if (this.discardedRequestIds.delete(requestKey)) return;
      const childSession = source.sessionId ? this.childSessions.get(source.sessionId) : null;
      if (source.sessionId && childSession?.type !== 'service_worker' && childSession?.documentLoaderId !== this.mainDocumentLoaderId) {
        this.noteRequestDone(requestKey);
        return;
      }
      if (source.sessionId && isFrameTargetType(childSession?.type) && !this.pendingRequests?.has(requestKey)) return;
      const row = this.pendingRequests?.get(requestKey)?.row;
      if (method === 'Network.loadingFailed') {
        const status = params?.errorText || 'failed';
        if (row && this.networkLogs.includes(row)) row.status = status;
        else this.pushNetwork({ method: 'ERR', url: row?.url || '', status, sourceOrigin: row?.sourceOrigin || webOriginOf(childSession?.url) });
      }
      this.noteRequestDone(requestKey);
      return;
    }
    if (method === 'Target.attachedToTarget') {
      const info = params?.targetInfo || {};
      const sessionId = params?.sessionId;
      if (!sessionId) return;
      const isFrame = isFrameTargetType(info.type);
      const isWorker = isWorkerTargetType(info.type);
      if (!isFrame && !isWorker) return;
      const known = this.childSessions.get(sessionId);
      if (known?.autoAttach) {
        if (info.url) known.url = info.url;
        if (info.targetId) known.frameId = info.targetId;
        return;
      }
      this.childSessions.set(sessionId, {
        sessionId,
        frameId: isFrame ? info.targetId || '' : '',
        url: info.url || '',
        type: info.type,
        parentSessionId: source.sessionId,
        documentLoaderId: source.sessionId
          ? this.childSessions.get(source.sessionId)?.documentLoaderId
          : this.mainDocumentLoaderId,
        autoAttach: true,
      });
      const child = childTarget(session.target, sessionId);
      this.sendCommand(child, 'Runtime.enable').catch(logIgnored);
      this.sendCommand(child, 'Network.enable').catch(logIgnored);
      if (!isWorker) {
        if (session.mcpNavigation) this.enableMcpNavigation(session.mcpNavigation, child).catch(logIgnored);
        this.sendCommand(child, 'Page.enable').catch(logIgnored);
        this.sendCommand(child, 'Page.addScriptToEvaluateOnNewDocument', {
          source: EARLY_MCP_ACTIVATION_GUARD,
          worldName: 'agy-browser-use',
        }).catch(logIgnored);
        this.sendCommand(child, 'Target.setAutoAttach', {
          autoAttach: true,
          waitForDebuggerOnStart: false,
          flatten: true,
          filter: AUTO_ATTACH_TARGET_FILTER,
        }).catch(logIgnored);
      }
      return;
    }
    if (method === 'Target.detachedFromTarget') {
      const detachedId = params?.sessionId;
      if (detachedId) {
        this.childSessions.delete(detachedId);
        session.mcpNavigation?.owners.delete(`${source.tabId ?? tabId}:${detachedId}`);
        this.clearExecutionContextsForSession(detachedId);
        this.clearSessionRequests(detachedId);
        this.clearPendingDialog({ tabId, sessionId: detachedId });
      }
    }
  }

  dialogTargetKey(target) {
    return `${target?.tabId ?? ''}:${target?.sessionId || ''}`;
  }

  currentPendingDialogEntry() {
    if (!this.pendingDialogs?.size) return null;
    let last = null;
    for (const entry of this.pendingDialogs.values()) last = entry;
    return last;
  }

  get pendingDialog() {
    if (this._manualPendingDialog) return this._manualPendingDialog;
    return this.currentPendingDialogEntry()?.dialog || null;
  }

  set pendingDialog(value) {
    if (!value) {
      this._manualPendingDialog = null;
      this.pendingDialogs?.clear();
      this.pendingDialogTarget = null;
      return;
    }
    if (this.session?.tabId != null) {
      this._manualPendingDialog = null;
      const target = { tabId: this.session.tabId };
      const key = this.dialogTargetKey(target);
      this.pendingDialogs.delete(key);
      this.pendingDialogs.set(key, { target, dialog: value, url: value.url });
      this.pendingDialogTarget = target;
      return;
    }
    this._manualPendingDialog = value;
  }

  clearPendingDialog(target = null) {
    if (!target) {
      this._manualPendingDialog = null;
      this.pendingDialogs.clear();
      this.pendingDialogTarget = null;
      this.invalidateSnapshot();
      return;
    }
    let removed = false;
    if ('sessionId' in target) {
      removed = this.pendingDialogs.delete(this.dialogTargetKey(target));
    } else {
      for (const [key, entry] of this.pendingDialogs) {
        if (entry.target.tabId === target.tabId) {
          this.pendingDialogs.delete(key);
          removed = true;
        }
      }
    }
    if (!removed) return;
    this.pendingDialogTarget = this.currentPendingDialogEntry()?.target || null;
    this.invalidateSnapshot();
  }

  forgetPopupTab(popupTabId) {
    if (this.session?.mcpNavigation?.owners) {
      const prefix = `${popupTabId}:`;
      for (const key of this.session.mcpNavigation.owners.keys()) {
        if (key.startsWith(prefix)) this.session.mcpNavigation.owners.delete(key);
      }
    }
    if (!this.popupTabs?.delete(popupTabId)) return;
    this.attachedPopupTabs.delete(popupTabId);
    this.popupTabUrls?.delete(popupTabId);
    this.clearPendingDialog({ tabId: popupTabId });
  }

  async attachPopupTab(popupTabId, ownerTabId, session) {
    if (!Number.isInteger(popupTabId) || popupTabId === ownerTabId) return;
    if (!this.session || this.session !== session || this.session.tabId !== ownerTabId) return;
    const assertActive = targetGuards.get(session.target);
    if (this.popupTabs.has(popupTabId)) return;
    this.popupTabs.add(popupTabId);
    const target = guardedTarget({ tabId: popupTabId }, assertActive);
    let abandoned = false;
    let attachedByUs = false;
    try {
      await this.invokeDebugger(async () => {
        assertActive?.();
        await chrome.debugger.attach(target, '1.3');
        if (abandoned) {
          await ignoreErrorAsync(() => chrome.debugger.detach(target));
          return;
        }
        attachedByUs = true;
      }, 'attach');
    } catch (err) {
      abandoned = true;
      const msg = String(err?.message || err);
      if (!/already/i.test(msg)) {
        this.popupTabs.delete(popupTabId);
        this.popupTabUrls?.delete(popupTabId);
        return;
      }
    }
    if (!this.session || this.session !== session || this.session.tabId !== ownerTabId || !this.popupTabs.has(popupTabId)) {
      this.popupTabs.delete(popupTabId);
      this.popupTabUrls?.delete(popupTabId);
      if (attachedByUs) await ignoreErrorAsync(() => chrome.debugger.detach(target));
      return;
    }
    try {
      assertActive?.();
    } catch {
      this.forgetPopupTab(popupTabId);
      if (attachedByUs) await ignoreErrorAsync(() => chrome.debugger.detach(target));
      return;
    }
    this.attachedPopupTabs.add(popupTabId);
    if (session.mcpNavigation) {
      const initialUrl = this.popupTabUrls?.get(popupTabId) || '';
      if (initialUrl && initialUrl !== 'about:blank' && !mcpGoalHostAllowed(initialUrl, session.mcpNavigation.hosts)) {
        session.mcpNavigation.blocked++;
        if (typeof chrome !== 'undefined' && typeof chrome.tabs?.remove === 'function') {
          void ignoreErrorAsync(() => chrome.tabs.remove(popupTabId));
        }
        this.forgetPopupTab(popupTabId);
        if (attachedByUs) await ignoreErrorAsync(() => chrome.debugger.detach(target));
        return;
      }
      await this.enableMcpNavigation(session.mcpNavigation, target).catch(logIgnored);
    }
    if (!this.popupTabUrls?.has(popupTabId) && typeof chrome !== 'undefined' && chrome.tabs?.get) {
      void ignoreErrorAsync(() => chrome.tabs.get(popupTabId), null).then((tab) => {
        const tabUrl = tab?.url || tab?.pendingUrl || '';
        if (tabUrl && this.popupTabs?.has(popupTabId) && !this.popupTabUrls?.has(popupTabId)) {
          this.popupTabUrls.set(popupTabId, tabUrl);
        }
      });
    }
    try {
      await this.sendCommand(target, 'Page.enable');
      await this.sendCommand(target, 'Page.addScriptToEvaluateOnNewDocument', {
        source: EARLY_MCP_ACTIVATION_GUARD,
        worldName: 'agy-browser-use',
      }).catch(logIgnored);
    } catch (err) {
      this.forgetPopupTab(popupTabId);
      if (attachedByUs) await ignoreErrorAsync(() => chrome.debugger.detach(target));
      console.warn('[cdp-session-manager] popup Page.enable failed:', err?.message || err);
    }
  }

  forgetDebuggerListeners() {
    if (this._boundEvent && chrome.debugger?.onEvent?.removeListener) {
      ignoreError(() => chrome.debugger.onEvent.removeListener(this._boundEvent));
      this._boundEvent = null;
    }
    if (this._boundDetach && chrome.debugger?.onDetach?.removeListener) {
      ignoreError(() => chrome.debugger.onDetach.removeListener(this._boundDetach));
      this._boundDetach = null;
    }
    if (this._boundTabCreated && typeof chrome !== 'undefined' && chrome.tabs?.onCreated?.removeListener) {
      ignoreError(() => chrome.tabs.onCreated.removeListener(this._boundTabCreated));
      this._boundTabCreated = null;
    }
    if (this._boundTabRemoved && typeof chrome !== 'undefined' && chrome.tabs?.onRemoved?.removeListener) {
      ignoreError(() => chrome.tabs.onRemoved.removeListener(this._boundTabRemoved));
      this._boundTabRemoved = null;
    }
  }

  clearAttachedSession() {
    this.session = null;
    this.resetSessionState();
  }

  noteExternalDetach(tabId) {
    if (!this.session || this.session.tabId !== tabId) return;
    const popupTabIds = [...(this.popupTabs || [])];
    this.forgetDebuggerListeners();
    this.clearAttachedSession();
    for (const popupTabId of popupTabIds) {
      void ignoreErrorAsync(() => chrome.debugger.detach({ tabId: popupTabId }));
    }
    this.onSessionChange?.(tabId, false);
  }

  async endSession(token) {
    if (token != null && this.session && this.session.token !== token) return;
    const session = this.session;
    const sessionToken = session?.token;
    if (session) await ignoreErrorAsync(() => this.clearRefs({ tabId: session.tabId }));
    if (this.session !== session || session?.token !== sessionToken) return;
    const popupTabIds = [...(this.popupTabs || [])];
    this.forgetDebuggerListeners();
    if (!session) return;
    this.clearAttachedSession();
    const detaching = Promise.all([
      ignoreErrorAsync(() => this.invokeDebugger(() => chrome.debugger.detach(session.target), 'detach')),
      ...popupTabIds.map((popupTabId) => ignoreErrorAsync(() => this.invokeDebugger(() => chrome.debugger.detach({ tabId: popupTabId }), 'detach'))),
    ]);
    this.sessionDetach = detaching;
    try {
      await detaching;
    } finally {
      if (this.sessionDetach === detaching) this.sessionDetach = null;
    }
    this.onSessionChange?.(session.tabId, false);
  }

  async withDebugger(tabId, fn, options = {}) {
    if (typeof chrome === 'undefined' || !chrome.debugger) {
      throw new Error('chrome.debugger API not available');
    }
    const assertActive = this.runAssertActive;
    const target = guardedTarget({ tabId }, assertActive);
    let abandoned = false;
    try {
      await this.invokeDebugger(async () => {
        assertActive?.();
        await chrome.debugger.attach(target, '1.3');
        if (abandoned) await ignoreErrorAsync(() => chrome.debugger.detach(target));
      }, 'attach', options);
    } catch (err) {
      abandoned = true;
      throw err;
    }
    try {
      assertActive?.();
      return await (options.observeFrames ? this.observeTemporaryFrames(target, () => fn(target)) : fn(target));
    } finally {
      const detaching = Promise.resolve().then(() => chrome.debugger.detach(target));
      detaching.catch(() => {});
      await ignoreErrorAsync(() => this.invokeDebugger(() => detaching, 'detach', options));
    }
  }

  async observeTemporaryFrames(target, capture) {
    const state = { children: new Map(), incomplete: false };
    const pending = new Set();
    const events = chrome.debugger.onEvent;
    const enable = (owner) => this.sendCommand(owner, 'Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
      filter: [{ type: 'iframe' }, { exclude: true }],
    }, FRAME_READ_TIMEOUT_MS).catch(() => { state.incomplete = true; });
    const onEvent = (source, method, params) => {
      if (source?.tabId !== target.tabId || (source.sessionId && !state.children.has(source.sessionId))) return;
      const sessionId = params?.sessionId;
      if (method === 'Target.detachedFromTarget') state.children.delete(sessionId);
      if (method !== 'Target.attachedToTarget' || !sessionId || params.targetInfo?.type !== 'iframe' || state.children.has(sessionId)) return;
      state.children.set(sessionId, {
        sessionId,
        frameId: params.targetInfo.targetId || '',
        type: 'iframe',
        url: params.targetInfo.url || '',
        parentSessionId: source.sessionId,
      });
      const setup = enable(childTarget(target, sessionId));
      pending.add(setup);
      void setup.then(() => pending.delete(setup));
    };
    this.temporaryFrameSessions.set(target, state);
    events?.addListener?.(onEvent);
    try {
      if (events?.addListener) {
        await enable(target);
        while (pending.size) await Promise.all(pending);
      } else {
        state.incomplete = true;
      }
      targetGuards.get(target)?.();
      return await capture();
    } finally {
      events?.removeListener?.(onEvent);
      this.temporaryFrameSessions.delete(target);
    }
  }

  frameSessionsFor(target) {
    return this.temporaryFrameSessions.get(target)?.children ?? this.childSessions;
  }

  invokeDebugger(work, label, { deadline, signal } = {}) {
    return new Promise((resolve, reject) => {
      const remaining = deadline === undefined ? Infinity : deadline - Date.now();
      const timeoutError = () => Object.assign(new Error(`CDP 응답 시간 초과: ${label}`), {
        isCommandTimeout: true,
        isDeadlineExceeded: remaining <= this.commandTimeoutMs,
      });
      const abortError = () => Object.assign(new Error('CDP command aborted'), { isAborted: true });
      if (signal?.aborted || remaining <= 0) {
        reject(signal?.aborted ? abortError() : timeoutError());
        return;
      }
      const finish = (settle, value) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        settle(value);
      };
      const onAbort = () => finish(reject, abortError());
      const timer = setTimeout(() => finish(reject, timeoutError()), Math.min(this.commandTimeoutMs, remaining));
      signal?.addEventListener('abort', onAbort, { once: true });
      Promise.resolve().then(work).then(
        (value) => finish(resolve, value),
        (err) => finish(reject, err),
      );
    });
  }

  async withSession(tabId, fn, options = {}) {
    const guarded = async (target) => {
      try {
        return await fn(target);
      } catch (err) {
        const outcome = this.dialogOutcome(err);
        if (outcome) return outcome;
        throw err;
      }
    };
    if (this.session?.tabId === tabId) {
      targetGuards.get(this.session.target)?.();
      return guarded(this.session.target);
    }
    return this.withDebugger(tabId, guarded, options);
  }

  dialogBlocksTarget(target) {
    return Boolean(this.pendingDialog) && target?.tabId === this.session?.tabId;
  }

  formatDialogMessage(message) {
    const text = redactSensitiveBodyText(this.#redactVaultText(message || ''));
    return capTextOnce(maskSensitivePlainText(text), DIALOG_MESSAGE_CAP);
  }

  dialogOriginLabel(dialog) {
    const originTabId = dialog?.tabId;
    if (originTabId == null || originTabId === this.session?.tabId) return '';
    const originUrl = dialog?.url ? redactNetUrl(dialog.url, this.#redactVaultText) : '';
    return ` [tab ${originTabId}${originUrl ? `: ${originUrl}` : ''}]`;
  }

  pendingDialogScopeError(entry) {
    return this.session?.dialogScopeError?.({ id: entry?.target.tabId, url: entry?.url }) || '';
  }

  dialogOpenedError(entry, alreadyOpen) {
    const scopeError = this.pendingDialogScopeError(entry);
    const dialog = scopeError ? null : entry?.dialog || this.pendingDialog;
    const origin = this.dialogOriginLabel(dialog);
    const dialogMessage = this.formatDialogMessage(dialog?.message);
    const err = new Error(scopeError || `dialog opened${origin}: ${dialog?.type || 'alert'} "${dialogMessage}"`);
    err.dialogScopeError = scopeError;
    err.isDialogOpened = true;
    err.alreadyOpen = alreadyOpen;
    err.dialog = dialog;
    return err;
  }

  targetCrashedError(method) {
    return new Error(method ? `탭 렌더러 충돌: ${method}` : '탭 렌더러 충돌');
  }

  sendCommand(target, method, params = {}, timeoutMs = this.commandTimeoutMs, options = {}) {
    const { commandLimiter } = options;
    if (commandLimiter) {
      return commandLimiter.run(() => this.#dispatchCommand(target, method, params, timeoutMs, options));
    }
    return this.#dispatchCommand(target, method, params, timeoutMs, options);
  }

  #dispatchCommand(target, method, params, timeoutMs, { deadline, signal, allowDuringDialog } = {}) {
    return new Promise((resolve, reject) => {
      if (method !== 'IO.close') targetGuards.get(target)?.();
      const remaining = deadline === undefined ? Infinity : deadline - Date.now();
      const timeoutError = () => {
        const error = new Error(`CDP 응답 시간 초과: ${method}`);
        error.isCommandTimeout = true;
        error.isDeadlineExceeded = remaining <= timeoutMs;
        return error;
      };
      const abortError = () => Object.assign(new Error('CDP command aborted'), { isAborted: true });
      if (signal?.aborted || remaining <= 0) {
        reject(signal?.aborted ? abortError() : timeoutError());
        return;
      }
      const sameSessionTab = Boolean(this.session && target?.tabId === this.session.tabId);
      if (sameSessionTab && this.sessionCrashed) {
        reject(this.targetCrashedError(method));
        return;
      }
      const watchDialog = !DIALOG_EXEMPT_METHODS.has(method) && !allowDuringDialog && sameSessionTab;
      if (watchDialog && this.pendingDialog) {
        reject(this.dialogOpenedError(this.currentPendingDialogEntry(), true));
        return;
      }
      let settled = false;
      let onDialog = null;
      let crashWaiter = null;
      const onAbort = () => finish(reject, abortError());
      const timer = setTimeout(() => finish(reject, timeoutError()), Math.min(timeoutMs, remaining));
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (onDialog) this._dialogWaiters.delete(onDialog);
        if (crashWaiter) this._crashWaiters.delete(crashWaiter);
        signal?.removeEventListener('abort', onAbort);
        if (fn === reject && value instanceof Error) value.message = this.secretVault.redact(value.message);
        fn(value);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      if (sameSessionTab) {
        crashWaiter = {
          sessionId: target?.sessionId || '',
          reject: () => finish(reject, this.targetCrashedError(method)),
        };
        this._crashWaiters.add(crashWaiter);
      }
      if (watchDialog) {
        onDialog = (entry) => finish(reject, this.dialogOpenedError(entry, false));
        this._dialogWaiters.add(onDialog);
      }
      try {
        chrome.debugger.sendCommand(target, method, params, (result) => {
          if (chrome.runtime.lastError) {
            finish(reject, new Error(chrome.runtime.lastError.message));
            return;
          }
          if (settled) {
            closeLatePdfStream(this, target, method, params, result);
            return;
          }
          finish(resolve, result);
        });
      } catch (err) {
        finish(reject, err);
      }
    });
  }

  dialogOutcome(err) {
    if (!err?.isDialogOpened) return null;
    if (err.dialogScopeError) return { ok: false, reason: err.dialogScopeError };
    const origin = this.dialogOriginLabel(err.dialog);
    const dialogMessage = this.formatDialogMessage(err.dialog?.message);
    const detail = `dialog opened${origin}: ${err.dialog?.type || 'alert'} "${dialogMessage}"`;
    const extra = origin
      ? { tabId: err.dialog.tabId, ...(err.dialog.url ? { url: redactNetUrl(err.dialog.url, this.#redactVaultText) } : {}) }
      : {};
    if (err.alreadyOpen) {
      return { ok: false, reason: 'dialog_open', detail: `${detail} (action not performed; answer it with a dialog action)`, ...extra };
    }
    return { ok: true, dialog: true, detail, ...extra };
  }

  hasBlockingDialog() {
    return Boolean(this.pendingDialog);
  }

  async acknowledgeDialog(tabId, accept, promptText) {
    if (!this.session || this.session.tabId !== tabId) {
      return { ok: false, reason: !this.session ? 'no_session' : 'tab_mismatch' };
    }
    targetGuards.get(this.session.target)?.();
    const entry = this.currentPendingDialogEntry();
    const scopeError = this.pendingDialogScopeError(entry);
    if (scopeError) return { ok: false, reason: scopeError };
    const dialog = entry?.dialog || this.pendingDialog;
    const target = entry?.target || this.pendingDialogTarget || this.session.target;
    const params = { accept: accept !== false };
    if (dialog?.type === 'prompt' || promptText) params.promptText = String(promptText || '');
    try {
      await this.sendCommand(target, 'Page.handleJavaScriptDialog', params);
      if (this.pendingDialogs.get(this.dialogTargetKey(target)) === entry) {
        this.clearPendingDialog({ tabId: target.tabId, sessionId: target.sessionId || '' });
      }
      return { ok: true, detail: accept === false ? 'dismissed' : 'accepted' };
    } catch (err) {
      return { ok: false, reason: err?.message || 'dialog_failed' };
    }
  }
}
