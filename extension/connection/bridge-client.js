import { observationEntries } from '../agent/snapshot/dom-snapshot.js';
import { normalizeUserInstructions, normalizeUserNote } from '../settings/user-instructions.js';
import { normalizeSiteNotePayload } from '../settings/site-notes.js';
import { QUERY_ACTION_HISTORY_LIMIT } from '../shared/query-action-limits.js';
import { agentCliName } from '../shared/agent-backend.js';
import { getLocale, t } from '../shared/i18n.js';
import { isLimitOutcome } from '../shared/limit-outcomes.js';
import { supportPreQueryFailure } from '../shared/pre-query-failure.js';

const RUN_END_OUTCOMES = new Set(['done', 'incomplete', 'stopped', 'needs_confirm', 'error']);

const QUERY_ACTION_FIELDS = [
  'goal',
  'url',
  'title',
  'snapshotText',
  'overflowNote',
  'dialogMessage',
  'dialogType',
  'interactiveElements',
  'step',
  'history',
  'threadContext',
  'backend',
  'model',
  'effort',
  'scope',
  'runId',
  'conversationId',
  'consoleText',
  'networkText',
  'downloadText',
  'repeatNote',
  'controlNote',
  'siteTools',
  'lastResults',
  'readResultArchive',
  'attachments',
  'attachmentsExpected',
  'screenToModel',
  'screenshot',
  'mcp',
  'mcpGoal',
  'allowedHosts',
  'userInstructions',
  'siteNote',
  'userNote',
  'planOnly',
  'remainingTokenBudget',
  'resultSchema',
  'resultSchemaError',
  'resultSchemaPreviousAnswer',
];

export { QUERY_ACTION_HISTORY_LIMIT };

export function buildQueryActionPayload(params) {
  const payload = {};
  for (const key of QUERY_ACTION_FIELDS) {
    if (params[key] !== undefined) payload[key] = params[key];
  }
  if (Array.isArray(payload.interactiveElements)) {
    payload.interactiveElements = observationEntries(payload.interactiveElements);
  }
  if (Array.isArray(payload.history)) {
    payload.history = payload.history.slice(-QUERY_ACTION_HISTORY_LIMIT);
  }
  const userInstructions = normalizeUserInstructions(payload.userInstructions);
  if (userInstructions) payload.userInstructions = userInstructions;
  else delete payload.userInstructions;
  const siteNote = normalizeSiteNotePayload(payload.siteNote);
  if (siteNote) payload.siteNote = siteNote;
  else delete payload.siteNote;
  const userNote = normalizeUserNote(payload.userNote);
  if (userNote) payload.userNote = userNote;
  else delete payload.userNote;
  return payload;
}

const FORCE_STATUS_TIMEOUT_MS = 35000;
const DEFAULT_CONNECT_TIMEOUT_MS = 5000;
const TOKEN_ENCODING_CHUNK_SIZE = 8192;
const ABORTED_QUERY_LIMIT = 32;
const ABORTED_QUERY_TTL_MS = 30_000;

export class BridgeClient {
  constructor({ host = '127.0.0.1', port = 8765, token = '', queryTimeoutMs = 390000, statusTimeoutMs = 17000, connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS } = {}) {
    this.host = host;
    this.port = port;
    this.token = token;
    this.queryTimeoutMs = queryTimeoutMs;
    this.statusTimeoutMs = statusTimeoutMs;
    this.connectTimeoutMs = connectTimeoutMs;
    this.ws = null;
    this.wsEndpoint = '';
    this.finishConnect = null;
    this.pendingRequests = new Map();
    this.abortedQueries = new Map();
    this.pendingRunEnds = new Map();
    this.onStatusChange = null;
    this.onMcpRequest = null;
    this.onMcpDisconnect = null;
    this.onLateUsage = null;
    this.panelState = null;
    this.isConnected = false;
    this.endpointRevision = 0;
    this.connectionGeneration = 0;
  }

  setToken(token) {
    if (this.token === token) return;
    this.token = token;
    this.resetSocket(true);
  }

  setPort(port) {
    const next = Number(port) || 8765;
    if (this.port === next) return;
    this.port = next;
    this.resetSocket(true);
  }

  endpointKey() {
    return JSON.stringify([this.host, this.port, this.token]);
  }

  #takeAbortedQuery(id) {
    const entry = this.abortedQueries.get(id);
    if (!entry) return undefined;
    clearTimeout(entry.timer);
    this.abortedQueries.delete(id);
    return performance.now() < entry.expiresAt ? entry.callback : undefined;
  }

  #clearAbortedQueries() {
    for (const { timer } of this.abortedQueries.values()) clearTimeout(timer);
    this.abortedQueries.clear();
  }

  #rememberAbortedQuery(id, callback) {
    if (this.abortedQueries.size >= ABORTED_QUERY_LIMIT) {
      this.#takeAbortedQuery(this.abortedQueries.keys().next().value);
    }
    this.abortedQueries.set(id, {
      callback,
      expiresAt: performance.now() + ABORTED_QUERY_TTL_MS,
      timer: setTimeout(() => this.abortedQueries.delete(id), ABORTED_QUERY_TTL_MS),
    });
  }

  resetSocket(endpointChanged = false) {
    if (endpointChanged) {
      this.endpointRevision += 1;
      this.pendingRunEnds.clear();
    }
    this.isConnected = false;
    this.finishConnect?.(false, new Error(t('bridge.error.reset')));
    this.finishConnect = null;
    if (this.ws) {
      this.ws.onopen = null;
      this.ws.onerror = null;
      this.ws.onclose = null;
      this.ws.onmessage = null;
      try { this.ws.close(); } catch {}
      this.ws = null;
      this.onMcpDisconnect?.();
      const pending = [...this.pendingRequests.values()];
      this.pendingRequests.clear();
      this.#clearAbortedQueries();
      for (const handler of pending) {
        handler.reject(new Error(t('bridge.error.reset')));
      }
    }
    if (endpointChanged) this.onStatusChange?.(false, true);
  }

  connect() {
    if (this.ws && this.wsEndpoint !== this.endpointKey()) this.resetSocket(true);
    if (this.isConnected && this.ws?.readyState === WebSocket.OPEN) {
      return Promise.resolve(true);
    }
    if (this.connectPromise) return this.connectPromise;
    if (this.ws) this.resetSocket();

    let settled = false;
    let resolveConnect;
    let rejectConnect;
    const promise = new Promise((resolve, reject) => {
      resolveConnect = resolve;
      rejectConnect = reject;
    });
    this.connectPromise = promise;
    let connectTimeout = null;
    const finish = (ok, value) => {
      if (settled) return;
      settled = true;
      if (connectTimeout) {
        clearTimeout(connectTimeout);
        connectTimeout = null;
      }
      if (this.connectPromise === promise) this.connectPromise = null;
      if (this.finishConnect === finish) this.finishConnect = null;
      if (ok) resolveConnect(value);
      else rejectConnect(value);
    };
    this.finishConnect = finish;

    try {
      const url = `ws://${this.host}:${this.port}/`;
      const tokenBytes = new TextEncoder().encode(this.token);
      let tokenBytesString = '';
      for (let start = 0; start < tokenBytes.length; start += TOKEN_ENCODING_CHUNK_SIZE) {
        tokenBytesString += String.fromCharCode(...tokenBytes.subarray(start, start + TOKEN_ENCODING_CHUNK_SIZE));
      }
      const encodedToken = btoa(tokenBytesString)
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
      this.ws = new WebSocket(url, ['agy-bridge', `agy-auth.${encodedToken}`]);
      this.wsEndpoint = this.endpointKey();
    } catch (err) {
      finish(false, new Error(t('bridge.error.createSocket', { message: err.message })));
      return promise;
    }

    const socket = this.ws;
    if (this.connectTimeoutMs > 0) {
      connectTimeout = setTimeout(() => {
        if (this.ws === socket) this.ws = null;
        socket.onopen = null;
        socket.onerror = null;
        socket.onclose = null;
        socket.onmessage = null;
        try { socket.close(); } catch {}
        finish(false, new Error(t('bridge.error.connectTimeout', { port: this.port })));
      }, this.connectTimeoutMs);
    }
    socket.onopen = () => {
      if (this.ws !== socket) return;
      this.isConnected = true;
      this.connectionGeneration += 1;
      this.sendLocale();
      this.sendPanelState();
      for (const message of this.pendingRunEnds.values()) this.send(message, socket);
      if (this.onStatusChange) this.onStatusChange(true);
      finish(true, true);
    };

    socket.onerror = () => {
      if (this.ws !== socket) return;
      finish(false, new Error(t('bridge.error.connectFailed', { port: this.port })));
    };

    socket.onclose = () => {
      if (this.ws !== socket) return;
      this.isConnected = false;
      this.onMcpDisconnect?.();
      if (this.onStatusChange) this.onStatusChange(false);
      finish(false, new Error(t('bridge.error.connectFailed', { port: this.port })));
      const pending = [...this.pendingRequests.values()];
      this.pendingRequests.clear();
      this.#clearAbortedQueries();
      for (const handler of pending) {
        handler.reject(new Error(t('bridge.error.disconnected')));
      }
    };

    socket.onmessage = (event) => {
      if (this.ws !== socket) return;
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }

      if (msg.type === 'action_result' && msg.id) {
        if (msg.success === false && msg.authFailedBackend) this.onAgentAuthFailure?.(msg.authFailedBackend);
        const handler = this.pendingRequests.get(msg.id);
        if (handler) {
          handler.resolve(msg);
        } else {
          this.#takeAbortedQuery(msg.id)?.(msg);
        }
      } else if (msg.type === 'local_result' && msg.id) {
        const handler = this.pendingRequests.get(msg.id);
        if (handler) handler.resolve(msg);
      } else if (msg.type === 'error' || msg.type === 'stopped') {
        if (msg.id) this.#takeAbortedQuery(msg.id);
        const handler = msg.id ? this.pendingRequests.get(msg.id) : null;
        const error = Object.assign(
          new Error(msg.error || (msg.type === 'stopped' ? t('bridge.error.stopped') : t('bridge.error.generic'))),
          { outcome: msg.type },
        );
        if (handler) {
          handler.reject(error);
        } else if (!msg.id) {
          this.failQueries(error);
        }
      } else if (msg.type === 'status_result' && msg.id) {
        const handler = this.pendingRequests.get(msg.id);
        if (handler?.kind === 'status') handler.resolve(msg);
      } else if ((msg.type === 'mcp_request' || msg.type === 'mcp_timeout') && msg.id) {
        this.onMcpRequest?.(msg, socket);
      } else if (msg.type === 'end_run_ack') {
        this.pendingRunEnds.delete(msg.runId);
      } else if (msg.type === 'late_usage' && msg.usage) {
        this.onLateUsage?.(msg);
      }
    };
    return promise;
  }

  async checkStatus({ force = false, backend } = {}) {
    const revision = this.endpointRevision;
    if (!this.isConnected) {
      await this.connect();
    }
    if (revision !== this.endpointRevision || !this.isConnected) {
      throw new Error(t('bridge.error.reset'));
    }

    const id = 'status_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);

    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        this.pendingRequests.delete(id);
        fn(value);
      };

      const timeout = setTimeout(() => {
        finish(reject, Object.assign(new Error(t('conn.statusResponseTimeout')), { code: 'status_timeout' }));
      }, force ? Math.max(this.statusTimeoutMs, FORCE_STATUS_TIMEOUT_MS) : this.statusTimeoutMs);

      this.pendingRequests.set(id, {
        kind: 'status',
        resolve: (data) => finish(resolve, data),
        reject: (err) => finish(reject, err),
      });

      try {
        this.ws.send(JSON.stringify({ type: 'check_status', id, force, backend, locale: getLocale() }));
      } catch (err) {
        finish(reject, err);
      }
    });
  }

  async queryAction(params, { signal, onAbortedResult, onSent } = {}) {
    const abortedError = () => Object.assign(new Error(t('bridge.error.queryCancelled')), {
      name: 'AbortError',
      aborted: true,
      reason: signal?.reason,
    });
    if (signal?.aborted) {
      throw abortedError();
    }
    if (!this.isConnected) {
      await this.connect();
    }
    if (signal?.aborted) {
      throw abortedError();
    }

    const id = 'req_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);

    return new Promise((resolve, reject) => {
      let settled = false;
      let onAbort = null;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        this.pendingRequests.delete(id);
        fn(value);
      };
      const timeout = setTimeout(() => {
        try {
          if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify({ type: 'stop' }));
          }
        } catch {}
        finish(reject, new Error(t('run.queryTimeout', { cli: agentCliName(params?.backend) })));
      }, this.queryTimeoutMs);

      if (signal) {
        onAbort = () => {
          if (settled) return;
          if (typeof onAbortedResult === 'function') {
            this.#rememberAbortedQuery(id, onAbortedResult);
          }
          if (signal.reason !== 'stopped' && this.ws && this.ws.readyState === WebSocket.OPEN) {
            try {
              this.ws.send(JSON.stringify({ type: 'abort_query', queryId: id, runId: params?.runId, reason: signal.reason }));
            } catch {}
          }
          finish(reject, abortedError());
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const connectionGeneration = this.connectionGeneration;
      this.pendingRequests.set(id, {
        kind: 'query',
        resolve: (data) => finish(resolve, { ...data, connectionGeneration }),
        reject: (err) => finish(reject, err),
      });

      try {
        this.ws.send(JSON.stringify({
          type: 'query_action',
          id,
          locale: getLocale(),
          ...buildQueryActionPayload(params),
        }));
        onSent?.(id);
      } catch (err) {
        finish(reject, err);
      }
    });
  }

  async runLocalAction(action, scope, runId, { signal, runDeadlineAt, connectionGeneration, conversationId } = {}) {
    const abortedError = () => Object.assign(new Error(t('bridge.error.localCancelled')), {
      name: 'AbortError',
      aborted: true,
      reason: signal?.reason,
    });
    if (signal?.aborted) {
      throw abortedError();
    }
    if (connectionGeneration !== undefined) {
      if (connectionGeneration !== this.connectionGeneration || !this.isConnected
        || this.ws?.readyState !== WebSocket.OPEN || this.wsEndpoint !== this.endpointKey()) {
        throw new Error(t('bridge.error.connectionChanged'));
      }
    } else if (!this.isConnected) {
      await this.connect();
    }
    if (signal?.aborted) {
      throw abortedError();
    }

    const id = 'local_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
    const socket = this.ws;
    const abortLocal = () => {
      if (this.ws !== socket || socket?.readyState !== WebSocket.OPEN) return;
      try {
        socket.send(JSON.stringify({ type: 'abort_local', queryId: id, runId }));
      } catch {}
    };

    return new Promise((resolve, reject) => {
      let settled = false;
      let onAbort = null;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        this.pendingRequests.delete(id);
        fn(value);
      };
      const timeout = setTimeout(() => {
        finish(reject, new Error(t('bridge.error.localTimeout')));
        abortLocal();
      }, this.queryTimeoutMs);

      if (signal) {
        onAbort = () => {
          if (settled) return;
          finish(reject, abortedError());
          if (signal.reason !== 'stopped') abortLocal();
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this.pendingRequests.set(id, {
        kind: 'local',
        resolve: (data) => finish(resolve, data),
        reject: (err) => finish(reject, err),
      });

      try {
        socket.send(JSON.stringify({
          type: 'local_action',
          id,
          locale: getLocale(),
          scope,
          runId,
          action,
          ...(conversationId ? { conversationId } : {}),
          ...(Number.isFinite(runDeadlineAt) ? { runDeadlineAt } : {}),
        }));
      } catch (err) {
        finish(reject, err);
      }
    });
  }

  failQueries(err) {
    for (const [id, handler] of [...this.pendingRequests.entries()]) {
      if (handler.kind !== 'query' && handler.kind !== 'local') continue;
      this.pendingRequests.delete(id);
      handler.reject(err);
    }
  }

  stop() {
    const id = 'stop_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try { this.ws.send(JSON.stringify({ type: 'stop', id })); } catch {}
    }
    this.failQueries(Object.assign(new Error(t('bridge.error.stopped')), { outcome: 'stopped' }));
  }

  reportActionExecution(runId, requestId, data) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type: 'action_execution', runId, requestId, data }));
      } catch {}
    }
  }

  endRun(runId, { outcome, step, steps, preQueryFailure } = {}) {
    if (typeof runId !== 'string' || !runId || this.pendingRunEnds.has(runId)) return;
    const failure = outcome === 'error' ? supportPreQueryFailure(preQueryFailure) : undefined;
    const message = {
      type: 'end_run',
      runId,
      endedAt: Date.now(),
      ...(RUN_END_OUTCOMES.has(outcome) || isLimitOutcome(outcome) ? { outcome } : {}),
      ...(Number.isInteger(step) && step >= 0 ? { step } : {}),
      ...(Number.isInteger(steps) && steps >= 0 ? { steps } : {}),
      ...(failure ? { preQueryFailure: failure } : {}),
    };
    this.pendingRunEnds.set(runId, message);
    this.send(message);
  }
  pauseRun(runId) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try { this.ws.send(JSON.stringify({ type: 'pause_run', runId })); } catch {}
    }
  }
  endConversation(conversationId) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try { this.ws.send(JSON.stringify({ type: 'end_conversation', conversationId })); } catch {}
    }
  }
  prepareSession({ backend, model, effort, scope, conversationId, url, screenToModel, userInstructions } = {}) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({
          type: 'prepare_session',
          backend,
          model,
          effort,
          scope,
          conversationId,
          url,
          screenToModel,
          userInstructions: normalizeUserInstructions(userInstructions),
        }));
      } catch {}
    }
  }
  send(message, socket = this.ws) {
    if (!socket || socket !== this.ws || socket.readyState !== WebSocket.OPEN) return false;
    try {
      socket.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }
  announcePanel(state = {}) {
    this.panelState = {
      tabId: Number.isInteger(state.tabId) && state.tabId > 0 ? state.tabId : null,
      focused: state.focused === true,
    };
    this.sendPanelState();
  }
  sendLocale(locale = getLocale()) {
    return this.send({ type: 'set_locale', locale });
  }
  sendPanelState() {
    if (!this.panelState) return false;
    return this.send({ type: 'panel_state', ...this.panelState });
  }
  replyMcp({ id, ok, result, error }, socket) {
    return this.send({ type: 'mcp_result', id, ok: ok === true, result, error }, socket);
  }

}
