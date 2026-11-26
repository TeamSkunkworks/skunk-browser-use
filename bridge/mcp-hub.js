export const MCP_RUN_TIMEOUT_MS = 16 * 60 * 1000;
export const MCP_READ_TIMEOUT_MS = 30 * 1000;
export const MCP_NO_PANEL_ERROR = '사이드 패널이 열려 있지 않습니다. 확장 프로그램 사이드 패널을 연 뒤 다시 요청하세요.';
export const MCP_PANEL_CLOSED_ERROR = '사이드 패널 연결이 끊어졌습니다.';
export const MCP_TIMEOUT_ERROR = '패널이 제한 시간 안에 응답하지 않았습니다.';

const panels = new Map();
const pending = new Map();
let timeouts = {
  list_shortcuts: MCP_READ_TIMEOUT_MS,
  run_shortcut: MCP_RUN_TIMEOUT_MS,
  run_goal: MCP_RUN_TIMEOUT_MS,
  cancel_run: MCP_READ_TIMEOUT_MS,
  get_run_status: MCP_READ_TIMEOUT_MS,
  get_run_history: MCP_READ_TIMEOUT_MS,
  observe_current_tab: MCP_READ_TIMEOUT_MS,
};
let nextId = 0;

export function selectMcpPanel(entries) {
  const list = (Array.isArray(entries) ? entries : []).filter((entry) => entry?.ws);
  if (!list.length) return null;
  const active = list.filter((entry) => entry.active);
  const pool = active.length ? active : list;
  return pool.reduce((best, entry) => (entry.seenAt >= best.seenAt ? entry : best));
}

export function setMcpTimeouts(next) {
  timeouts = {
    list_shortcuts: MCP_READ_TIMEOUT_MS,
    run_shortcut: MCP_RUN_TIMEOUT_MS,
    run_goal: MCP_RUN_TIMEOUT_MS,
    cancel_run: MCP_READ_TIMEOUT_MS,
    get_run_status: MCP_READ_TIMEOUT_MS,
    get_run_history: MCP_READ_TIMEOUT_MS,
    observe_current_tab: MCP_READ_TIMEOUT_MS,
    ...next,
  };
}

export function resetMcpHub() {
  for (const req of pending.values()) clearTimeout(req.timer);
  pending.clear();
  panels.clear();
  setMcpTimeouts();
  nextId = 0;
}

export function noteMcpPanel(ws, state = {}) {
  if (!ws) return null;
  const prev = panels.get(ws);
  const tabId = Number.isInteger(state.tabId) && state.tabId > 0 ? state.tabId : (prev?.tabId ?? null);
  const entry = {
    ws,
    tabId,
    active: state.active === true,
    seenAt: Date.now(),
  };
  panels.set(ws, entry);
  return entry;
}

export function forgetMcpPanel(ws) {
  panels.delete(ws);
  for (const [id, req] of pending) {
    if (req.panel !== ws) continue;
    clearTimeout(req.timer);
    pending.delete(id);
    req.resolve({ ok: false, error: MCP_PANEL_CLOSED_ERROR });
  }
}

export function mcpPanels() {
  return [...panels.values()];
}

function send(ws, message) {
  if (!ws || ws.readyState !== 1) return false;
  try {
    ws.send(JSON.stringify(message));
    return true;
  } catch {
    return false;
  }
}

export function dispatchMcpTool(name, args, { onProgress } = {}) {
  const panel = selectMcpPanel([...panels.values()]);
  if (!panel) return Promise.resolve({ ok: false, error: MCP_NO_PANEL_ERROR });
  nextId += 1;
  const id = `mcp_${Date.now().toString(36)}_${nextId}`;
  const timeoutMs = timeouts[name] || MCP_READ_TIMEOUT_MS;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      if (name === 'run_goal' || name === 'run_shortcut') {
        send(panel.ws, { type: 'mcp_timeout', id });
      }
      resolve({ ok: false, error: MCP_TIMEOUT_ERROR });
    }, timeoutMs);
    pending.set(id, { resolve, timer, panel: panel.ws, name, onProgress });
    if (!send(panel.ws, { type: 'mcp_request', id, tool: name, args })) {
      clearTimeout(timer);
      pending.delete(id);
      panels.delete(panel.ws);
      resolve({ ok: false, error: MCP_NO_PANEL_ERROR });
    }
  });
}

export function completeMcpResult(msg, ws) {
  if (!msg || typeof msg.id !== 'string' || !ws) return false;
  const req = pending.get(msg.id);
  if (!req || req.panel !== ws) return false;
  clearTimeout(req.timer);
  pending.delete(msg.id);
  if (msg.ok === true) {
    const result = req.name === 'get_run_status' ? safeRunStatus(msg.result) : (msg.result ?? null);
    req.resolve(req.name === 'get_run_status' && !result
      ? { ok: false, error: 'Invalid run status' }
      : { ok: true, result });
  } else req.resolve({ ok: false, error: String(msg.error || '요청이 거절되었습니다.') });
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
  if (!req || req.panel !== ws) return false;
  const status = safeRunStatus(msg.status);
  if (!status) return false;
  if (typeof req.onProgress === 'function') {
    try { req.onProgress(status); } catch {}
  }
  return true;
}
