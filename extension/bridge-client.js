import { normalizeUserInstructions, normalizeUserNote } from './user-instructions.js';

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
  'attachments',
  'screenToModel',
  'screenshot',
  'mcp',
  'mcpGoal',
  'allowedHosts',
  'userInstructions',
  'userNote',
  'planOnly',
];

const QUERY_ACTION_HISTORY_LIMIT = 8;

export function buildQueryActionPayload(params) {
  const payload = {};
  for (const key of QUERY_ACTION_FIELDS) {
    if (params[key] !== undefined) payload[key] = params[key];
  }
  if (Array.isArray(payload.history)) {
    payload.history = payload.history.slice(-QUERY_ACTION_HISTORY_LIMIT);
  }
  const userInstructions = normalizeUserInstructions(payload.userInstructions);
  if (userInstructions) payload.userInstructions = userInstructions;
  else delete payload.userInstructions;
  const userNote = normalizeUserNote(payload.userNote);
  if (userNote) payload.userNote = userNote;
  else delete payload.userNote;
  return payload;
}

export class BridgeClient {
  constructor({ host = '127.0.0.1', port = 8765, token = '', queryTimeoutMs = 390000, statusTimeoutMs = 17000 } = {}) {
    this.host = host;
    this.port = port;
    this.token = token;
    this.queryTimeoutMs = queryTimeoutMs;
    this.statusTimeoutMs = statusTimeoutMs;
    this.ws = null;
    this.wsEndpoint = '';
    this.finishConnect = null;
    this.pendingRequests = new Map();
    this.onStatusChange = null;
    this.onMcpRequest = null;
    this.panelState = null;
    this.isConnected = false;
  }

  setToken(token) {
    this.token = token;
  }

  setPort(port) {
    this.port = Number(port) || 8765;
  }

  endpointKey() {
    return JSON.stringify([this.host, this.port, this.token]);
  }

  resetSocket() {
    this.finishConnect?.(false, new Error('브리지 연결이 재설정되었습니다.'));
    this.finishConnect = null;
    if (this.ws) {
      this.ws.onopen = null;
      this.ws.onerror = null;
      this.ws.onclose = null;
      this.ws.onmessage = null;
      try { this.ws.close(); } catch (_) {}
      this.ws = null;
      const pending = [...this.pendingRequests.values()];
      this.pendingRequests.clear();
      for (const handler of pending) {
        handler.reject(new Error('브리지 연결이 재설정되었습니다.'));
      }
    }
  }

  connect() {
    if (this.ws && this.wsEndpoint !== this.endpointKey()) this.resetSocket();
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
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
    const finish = (ok, value) => {
      if (settled) return;
      settled = true;
      if (this.connectPromise === promise) this.connectPromise = null;
      if (ok) resolveConnect(value);
      else rejectConnect(value);
    };
    this.finishConnect = finish;

    const url = `ws://${this.host}:${this.port}/`;
    const encodedToken = btoa(String.fromCharCode(...new TextEncoder().encode(this.token)))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    try {
      this.ws = new WebSocket(url, ['agy-bridge', `agy-auth.${encodedToken}`]);
      this.wsEndpoint = this.endpointKey();
    } catch (err) {
      finish(false, new Error('WebSocket 생성 실패: ' + err.message));
      return promise;
    }

    this.ws.onopen = () => {
      this.isConnected = true;
      this.sendPanelState();
      if (this.onStatusChange) this.onStatusChange(true);
      finish(true, true);
    };

    this.ws.onerror = () => {
      finish(false, new Error('브리지 서버 연결 실패 (127.0.0.1:' + this.port + ' 실행 여부와 토큰을 확인하세요)'));
    };

    this.ws.onclose = () => {
      this.isConnected = false;
      if (this.onStatusChange) this.onStatusChange(false);
      finish(false, new Error('브리지 서버 연결 실패 (127.0.0.1:' + this.port + ' 실행 여부와 토큰을 확인하세요)'));
      const pending = [...this.pendingRequests.values()];
      this.pendingRequests.clear();
      for (const handler of pending) {
        handler.reject(new Error('브리지 연결이 끊어졌습니다.'));
      }
    };

    this.ws.onmessage = (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch (_) {
        return;
      }

      if (msg.type === 'action_result' && msg.id) {
        const handler = this.pendingRequests.get(msg.id);
        if (handler) handler.resolve(msg);
      } else if (msg.type === 'local_result' && msg.id) {
        const handler = this.pendingRequests.get(msg.id);
        if (handler) handler.resolve(msg);
      } else if (msg.type === 'error' || msg.type === 'stopped') {
        const handler = msg.id ? this.pendingRequests.get(msg.id) : null;
        const error = Object.assign(
          new Error(msg.error || (msg.type === 'stopped' ? '작업이 중지되었습니다.' : '브리지 오류')),
          { outcome: msg.type },
        );
        if (handler) {
          handler.reject(error);
        } else if (!msg.id) {
          this.failQueries(error);
        }
      } else if (msg.type === 'status_result') {
        let handler = msg.id ? this.pendingRequests.get(msg.id) : null;
        if (!handler) {
          for (const req of this.pendingRequests.values()) {
            if (req.kind === 'status') {
              handler = req;
              break;
            }
          }
        }
        if (handler) {
          handler.resolve(msg);
        }
      } else if (msg.type === 'pong') {
        const handler = this.pendingRequests.get('ping');
        if (handler) {
          this.pendingRequests.delete('ping');
          handler.resolve(msg);
        }
      } else if ((msg.type === 'mcp_request' || msg.type === 'mcp_timeout') && msg.id) {
        this.onMcpRequest?.(msg);
      }
    };
    return promise;
  }

  async checkAgyStatus({ force = false } = {}) {
    if (!this.isConnected) {
      await this.connect();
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
        finish(reject, new Error('agy 상태 확인 응답 시간 초과'));
      }, this.statusTimeoutMs);

      this.pendingRequests.set(id, {
        kind: 'status',
        resolve: (data) => finish(resolve, data),
        reject: (err) => finish(reject, err),
      });

      try {
        this.ws.send(JSON.stringify({ type: 'check_status', id, force }));
      } catch (err) {
        finish(reject, err);
      }
    });
  }

  async queryAction(params, { signal } = {}) {
    const abortedError = () => Object.assign(new Error('질의가 취소되었습니다.'), {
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
        } catch (_) {}
        finish(reject, new Error('agy 응답이 제한 시간 안에 오지 않았습니다.'));
      }, this.queryTimeoutMs);

      if (signal) {
        onAbort = () => {
          if (settled) return;
          if (signal.reason !== 'stopped' && this.ws && this.ws.readyState === WebSocket.OPEN) {
            try {
              this.ws.send(JSON.stringify({ type: 'abort_query', queryId: id, runId: params?.runId }));
            } catch (_) {}
          }
          finish(reject, abortedError());
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this.pendingRequests.set(id, {
        kind: 'query',
        resolve: (data) => finish(resolve, data),
        reject: (err) => finish(reject, err),
      });

      try {
        this.ws.send(JSON.stringify({
          type: 'query_action',
          id,
          ...buildQueryActionPayload(params),
        }));
      } catch (err) {
        finish(reject, err);
      }
    });
  }

  async runLocalAction(action, scope, runId) {
    if (!this.isConnected) {
      await this.connect();
    }

    const id = 'local_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);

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
        finish(reject, new Error('로컬 실행 응답이 제한 시간 안에 오지 않았습니다.'));
      }, this.queryTimeoutMs);

      this.pendingRequests.set(id, {
        kind: 'local',
        resolve: (data) => finish(resolve, data),
        reject: (err) => finish(reject, err),
      });

      try {
        this.ws.send(JSON.stringify({ type: 'local_action', id, scope, runId, action }));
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
      try { this.ws.send(JSON.stringify({ type: 'stop', id })); } catch (_) {}
    }
    this.failQueries(Object.assign(new Error('작업이 중지되었습니다.'), { outcome: 'stopped' }));
  }

  endRun(runId) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try { this.ws.send(JSON.stringify({ type: 'end_run', runId })); } catch (_) {}
    }
  }
  pauseRun(runId) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try { this.ws.send(JSON.stringify({ type: 'pause_run', runId })); } catch (_) {}
    }
  }
  endConversation(conversationId) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try { this.ws.send(JSON.stringify({ type: 'end_conversation', conversationId })); } catch (_) {}
    }
  }
  prepareSession({ model, effort, scope, conversationId, url, screenToModel, userInstructions } = {}) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({
          type: 'prepare_session',
          model,
          effort,
          scope,
          conversationId,
          url,
          screenToModel,
          userInstructions: normalizeUserInstructions(userInstructions),
        }));
      } catch (_) {}
    }
  }
  send(message) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(message));
      return true;
    } catch (_) {
      return false;
    }
  }
  announcePanel(state = {}) {
    this.panelState = {
      tabId: Number.isInteger(state.tabId) && state.tabId > 0 ? state.tabId : null,
      active: state.active === true,
    };
    this.sendPanelState();
  }
  sendPanelState() {
    if (!this.panelState) return false;
    return this.send({ type: 'panel_state', ...this.panelState });
  }
  replyMcp({ id, ok, result, error }) {
    return this.send({ type: 'mcp_result', id, ok: ok === true, result, error });
  }



  disconnect() {
    if (this.ws) {
      try { this.ws.close(); } catch (_) {}
      this.ws = null;
      this.isConnected = false;
    }
  }
}
