export const MCP_RUN_TIMEOUT_MS = 16 * 60 * 1000;
export const MCP_READ_TIMEOUT_MS = 30 * 1000;
export const MCP_RUN_STOP_TIMEOUT_MS = 30 * 1000;
export const MCP_NO_PANEL_ERROR = '사이드 패널이 열려 있지 않습니다. 확장 프로그램 사이드 패널을 연 뒤 다시 요청하세요.';
const MCP_NO_FOCUSED_PANEL_ERROR = '현재 포커스된 Chrome 창의 사이드 패널을 확인할 수 없습니다. 해당 창에서 패널을 열고 다시 요청하세요.';
export const MCP_PANEL_CLOSED_ERROR = '사이드 패널 연결이 끊어졌습니다.';
export const MCP_TIMEOUT_ERROR = '패널이 제한 시간 안에 응답하지 않았습니다.';
export const MCP_RUN_IN_PROGRESS_ERROR = '이미 MCP 실행이 진행 중입니다.';
export const MCP_RUN_STOP_PENDING_ERROR = '이전 MCP 실행의 종료 확인을 기다리고 있습니다.';

const panels = new Map();
const pending = new Map();
let isolatedPanels = new WeakSet();
let activeRun = null;
let timeouts = {
  list_shortcuts: MCP_READ_TIMEOUT_MS,
  run_shortcut: MCP_RUN_TIMEOUT_MS,
  run_goal: MCP_RUN_TIMEOUT_MS,
  run_stop: MCP_RUN_STOP_TIMEOUT_MS,
  cancel_run: MCP_READ_TIMEOUT_MS,
  get_run_status: MCP_READ_TIMEOUT_MS,
  get_run_history: MCP_READ_TIMEOUT_MS,
  observe_current_tab: MCP_READ_TIMEOUT_MS,
};
let nextId = 0;

export function selectMcpPanel(entries) {
  if (typeof entries?.[Symbol.iterator] !== 'function') return null;
  let focused = null;
  for (const entry of entries) {
    if (entry?.ws?.readyState !== 1 || entry.focused !== true || !entry.tabId) continue;
    if (focused) return null;
    focused = entry;
  }
  return focused;
}

function selectMcpReadSocket() {
  let fallback = null;
  for (const { ws, focused } of panels.values()) {
    if (ws.readyState !== 1) continue;
    if (focused) return ws;
    fallback ??= ws;
  }
  return fallback;
}

export function setMcpTimeouts(next) {
  timeouts = {
    list_shortcuts: MCP_READ_TIMEOUT_MS,
    run_shortcut: MCP_RUN_TIMEOUT_MS,
    run_goal: MCP_RUN_TIMEOUT_MS,
    run_stop: MCP_RUN_STOP_TIMEOUT_MS,
    cancel_run: MCP_READ_TIMEOUT_MS,
    get_run_status: MCP_READ_TIMEOUT_MS,
    get_run_history: MCP_READ_TIMEOUT_MS,
    observe_current_tab: MCP_READ_TIMEOUT_MS,
    ...next,
  };
}

export function resetMcpHub() {
  for (const [id, req] of pending) removePending(id, req);
  panels.clear();
  isolatedPanels = new WeakSet();
  setMcpTimeouts();
  nextId = 0;
}

export function noteMcpPanel(ws, state = {}) {
  if (!ws || isolatedPanels.has(ws)) return null;
  const entry = {
    ws,
    tabId: Number.isInteger(state.tabId) && state.tabId > 0 ? state.tabId : null,
    focused: state.focused === true,
  };
  panels.set(ws, entry);
  return entry;
}

function isStopPending(req) {
  return req?.timedOut || req?.cancelled;
}

export function forgetMcpPanel(ws) {
  panels.delete(ws);
  for (const [id, req] of pending) {
    if (req.panel !== ws) continue;
    removePending(id, req);
    if (!isStopPending(req)) req.resolve({ ok: false, error: MCP_PANEL_CLOSED_ERROR });
  }
}

function isolateMcpPanel(ws) {
  if (!ws) return;
  isolatedPanels.add(ws);
  forgetMcpPanel(ws);
  try {
    if (typeof ws.terminate === 'function') {
      ws.terminate();
    } else if (typeof ws.close === 'function') {
      ws.close();
    }
  } catch {}
}

function removePending(id, req) {
  clearTimeout(req.timer);
  req.detach?.();
  pending.delete(id);
  if (activeRun === req) activeRun = null;
}

function send(ws, message) {
  if (!ws || ws.readyState !== 1) return false;
  try {
    ws.send(JSON.stringify(message), (err) => {
      if (err) isolateMcpPanel(ws);
    });
    return true;
  } catch {
    return false;
  }
}

function requestRunStop(req) {
  const { id, panel } = req;
  if (!send(panel, { type: 'mcp_timeout', id })) {
    isolateMcpPanel(panel);
    return;
  }
  req.timer = setTimeout(() => {
    if (pending.get(id) === req) isolateMcpPanel(panel);
  }, timeouts.run_stop || MCP_RUN_STOP_TIMEOUT_MS).unref();
}

export function dispatchMcpTool(name, args, { onProgress, signal } = {}) {
  const execution = name === 'run_goal' || name === 'run_shortcut';
  const control = name === 'get_run_status' || name === 'cancel_run';
  if (execution && activeRun) {
    return Promise.resolve({
      ok: false,
      error: isStopPending(activeRun) ? MCP_RUN_STOP_PENDING_ERROR : MCP_RUN_IN_PROGRESS_ERROR,
    });
  }
  const owner = control ? activeRun : null;
  if (name === 'cancel_run' && (!owner || (args?.runId !== undefined && owner.runId && owner.runId !== args.runId))) {
    return Promise.resolve({ ok: true, result: { status: 'not_running' } });
  }
  const tabIndependentRead = name === 'list_shortcuts' || name === 'get_run_history'
    || (name === 'get_run_status' && !owner);
  const ws = owner?.panel ?? (tabIndependentRead ? selectMcpReadSocket() : selectMcpPanel(panels.values())?.ws);
  if (!ws) {
    const error = !tabIndependentRead && selectMcpReadSocket() ? MCP_NO_FOCUSED_PANEL_ERROR : MCP_NO_PANEL_ERROR;
    return Promise.resolve({ ok: false, error });
  }
  nextId += 1;
  const id = `mcp_${Date.now().toString(36)}_${nextId}`;
  const timeoutMs = timeouts[name] || MCP_READ_TIMEOUT_MS;
  if (signal?.aborted) return Promise.resolve({ ok: false, error: 'MCP 요청이 취소되었습니다.' });
  return new Promise((resolve) => {
    const req = { id, resolve, panel: ws, name, args, onProgress, runId: null, timedOut: false };
    if (signal) {
      const cancel = () => {
        if (isStopPending(req)) return;
        if (execution) {
          clearTimeout(req.timer);
          req.cancelled = true;
          req.onProgress = undefined;
          requestRunStop(req);
        } else {
          removePending(id, req);
        }
        resolve({ ok: false, error: 'MCP 요청이 취소되었습니다.' });
      };
      signal.addEventListener('abort', cancel, { once: true });
      req.detach = () => signal.removeEventListener('abort', cancel);
    }
    req.timer = setTimeout(() => {
      if (execution) {
        req.timedOut = true;
        requestRunStop(req);
      } else {
        const shouldIsolate = name === 'cancel_run' && isStopPending(activeRun) && activeRun.panel === ws;
        removePending(id, req);
        if (shouldIsolate) isolateMcpPanel(ws);
      }
      resolve({ ok: false, error: MCP_TIMEOUT_ERROR });
    }, timeoutMs).unref();
    pending.set(id, req);
    if (execution) activeRun = req;
    if (!send(ws, { type: 'mcp_request', id, tool: name, args })) {
      isolateMcpPanel(ws);
    }
  });
}

function hasInvalidCancelRunId(args) {
  return args?.runId !== undefined
    && (typeof args.runId !== 'string' || !args.runId.trim() || args.runId.length > 100);
}

export function completeMcpResult(msg, ws) {
  if (!msg || typeof msg.id !== 'string' || !ws) return false;
  const req = pending.get(msg.id);
  if (!req || req.panel !== ws) return false;
  removePending(msg.id, req);
  if (isStopPending(req)) return true;
  if (msg.ok === true) {
    if (req.name === 'get_run_status') {
      const status = safeRunStatus(msg.result);
      if (!status) {
        req.resolve({ ok: false, error: 'Invalid run status' });
      } else {
        const stopPending = isStopPending(activeRun) && activeRun.panel === ws;
        req.resolve({ ok: true, result: stopPending ? { ...status, stopPending: true } : status });
      }
      return true;
    }
    req.resolve({ ok: true, result: msg.result ?? null });
  } else {
    if (req.name === 'cancel_run' && isStopPending(activeRun) && activeRun.panel === ws
      && !hasInvalidCancelRunId(req.args)) {
      isolateMcpPanel(ws);
    }
    req.resolve({ ok: false, error: String(msg.error || '요청이 거절되었습니다.') });
  }
  return true;
}

const STATUS_TEXTS = new Set(['idle', 'starting', 'running', 'paused', 'completed', 'stopped', 'error']);

function safeRunStatus(status) {
  if (!status || typeof status.running !== 'boolean'
    || !(status.runId === null || (typeof status.runId === 'string' && status.runId.length <= 100))
    || !Number.isSafeInteger(status.step) || status.step < 0
    || !STATUS_TEXTS.has(status.statusText)
    || !(status.startedAt === null || (Number.isFinite(status.startedAt) && status.startedAt >= 0))) return null;
  return {
    running: status.running,
    runId: status.runId,
    step: status.step,
    statusText: status.statusText,
    startedAt: status.startedAt,
  };
}

export function forwardMcpProgress(msg, ws) {
  if (!msg || typeof msg.id !== 'string' || !ws) return false;
  const req = pending.get(msg.id);
  if (!req || req.panel !== ws || isStopPending(req)) return false;
  const status = safeRunStatus(msg.status);
  if (!status) return false;
  if (req === activeRun && status.runId) {
    if (req.runId && req.runId !== status.runId) return false;
    req.runId = status.runId;
  }
  if (typeof req.onProgress === 'function') {
    try { req.onProgress(status); } catch {}
  }
  return true;
}
