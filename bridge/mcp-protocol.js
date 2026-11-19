import { normalizeMcpAllowedHosts } from '../extension/mcp-policy.js';
import { validateResultSchema } from '../extension/agent/result-schema.js';

export const MCP_PROTOCOL_VERSION = '2024-11-05';
export const MCP_PROTOCOL_VERSIONS = Object.freeze(['2024-11-05', '2025-03-26', '2025-06-18']);
export const MCP_SERVER_NAME = 'agy-browser-use';
export const MCP_SERVER_VERSION = '1.0.0';
export const MCP_TOOL_NAMES = Object.freeze(['run_shortcut', 'run_goal', 'cancel_run', 'get_run_status', 'get_run_history', 'observe_current_tab']);
export const DENIED_MCP_TOOLS = Object.freeze([
  'shell',
  'write_file',
  'read_file',
  'list_dir',
  'system_info',
  'local_action',
  'query_action',
]);

const COMMAND_MAX = 200;
const QUERY_MAX = 200;
const THREAD_ID_MAX = 80;
const THREAD_ID_PATTERN = /^h_\d+_[a-z0-9]+$/;
const HISTORY_LIMIT_DEFAULT = 10;
const HISTORY_LIMIT_MAX = 20;

export const MCP_TOOLS = Object.freeze([
  {
    name: 'run_shortcut',
    description: '저장된 단축어를 열린 사이드 패널의 현재 탭에서 실행합니다. 요청은 패널에 표시되고, 이미 실행 중이면 거절됩니다. 실행 범위는 브라우저로 고정되며 셸·파일 쓰기는 하지 않습니다.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', minLength: 1, maxLength: COMMAND_MAX, description: '단축어 명령. 예: /news' },
      },
      required: ['command'],
      additionalProperties: false,
    },
  },
  {
    name: 'run_goal',
    description: '열린 사이드 패널에 목표를 표시하고 브라우저에서 실행합니다. 이미 실행 중이면 거절됩니다. allowedHosts가 없으면 현재 탭만 사용합니다. 셸·파일·화면 캡처·임의 JavaScript·사이트 도구 호출은 사용할 수 없습니다. 호스트 제한은 페이지 스크립트나 폼의 네트워크 전송을 차단하지 않습니다.',
    inputSchema: {
      type: 'object',
      properties: {
        goal: { type: 'string', minLength: 1, maxLength: 500 },
        maxSteps: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
        maxTokens: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
        allowedHosts: { type: 'array', items: { type: 'string', minLength: 1 }, description: '이동을 허용할 정확한 호스트 이름 목록. 생략하거나 비우면 현재 탭만 사용합니다.' },
        resultSchema: { type: 'object', description: '선택적 출력 JSON 스키마. { "fields": { "<name>": { "type": "string"|"number"|"boolean"|"array"|"object", "required": true|false } } }. 최상위 `ok`는 실행 완료 여부이며, 스키마 충족 여부는 `structured.ok`로 확인합니다.' },
      },
      required: ['goal'],
      additionalProperties: false,
    },
  },
  {
    name: 'cancel_run',
    description: '현재 실행 중인 MCP 실행만 중지합니다. runId가 있으면 일치하는 실행만 중지하며 실행 잠금을 잡지 않습니다.',
    inputSchema: {
      type: 'object',
      properties: { runId: { type: 'string', minLength: 1, maxLength: 100 } },
      additionalProperties: false,
    },
  },
  {
    name: 'get_run_status',
    description: '현재 실행 상태만 조회합니다. 페이지 내용이나 목표를 반환하지 않고 실행 잠금을 잡지 않습니다.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_run_history',
    description: '사이드 패널에 저장된 실행 기록을 조회합니다. 실행을 시작하지 않고 실행 잠금을 잡지 않습니다. 저장된 값은 이미 마스킹된 기록입니다.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '목표 텍스트 검색어. 비우면 최근 기록입니다.' },
        threadId: { type: 'string', description: '한 대화의 id. 있으면 query보다 우선합니다.' },
        limit: { type: 'integer', minimum: 1, maximum: HISTORY_LIMIT_MAX, description: '목록 개수. 1에서 20, 기본 10.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'observe_current_tab',
    description: '현재 탭의 주소, 제목, 본문, 요소를 읽습니다. 클릭·입력·이동은 하지 않습니다. 실행 중이면 거절되고, 화면 캡처는 반환하지 않습니다.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
]);

const MCP_INSTRUCTIONS = [
  'Open the agy-browser-use side panel before calling tools.',
  'Only run_shortcut, run_goal, cancel_run, get_run_status, get_run_history, and observe_current_tab are available.',
  'Runs use browser scope, appear in the panel, and only one run may be active. Goals without allowedHosts stay in the current tab.',
  'For run_goal, the top-level ok reports whether the run completed; check structured.ok for resultSchema validation.',
  'Shell, file read, and file write tools are not exposed.',
  '사이드 패널이 열려 있어야 합니다. 단축어 실행은 브라우저 범위로 고정되고 패널에 표시되며 한 번에 하나만 실행됩니다.',
].join(' ');

export function incomingQueryScope(scope, mcp) {
  return mcp === true ? 'browser' : scope;
}

export function negotiateProtocolVersion(version) {
  return MCP_PROTOCOL_VERSIONS.includes(version) ? version : MCP_PROTOCOL_VERSIONS[MCP_PROTOCOL_VERSIONS.length - 1];
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

function toolError(id, message) {
  return {
    jsonrpc: '2.0',
    id,
    result: { content: [{ type: 'text', text: message }], isError: true },
  };
}

function toolSuccess(id, result) {
  const text = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
  return {
    jsonrpc: '2.0',
    id,
    result: { content: [{ type: 'text', text }], isError: false },
  };
}

function stringArg(value, max) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || text.length > max) return null;
  return text;
}

export function validateToolArguments(name, args) {
  if (!MCP_TOOL_NAMES.includes(name)) {
    const denied = DENIED_MCP_TOOLS.includes(name);
    return {
      ok: false,
      error: denied
        ? `도구 "${name}"는 노출되지 않습니다. 셸·파일 도구는 사용할 수 없습니다.`
        : `도구 "${name}"는 없습니다. 사용 가능: ${MCP_TOOL_NAMES.join(', ')}`,
    };
  }
  if (args == null) args = {};
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, error: 'arguments는 객체여야 합니다.' };
  }
  const tool = MCP_TOOLS.find((item) => item.name === name);
  const allowed = new Set(Object.keys(tool.inputSchema.properties));
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) return { ok: false, error: `허용되지 않은 인자입니다: ${key}` };
  }
  if (name === 'run_shortcut') {
    const command = stringArg(args.command, COMMAND_MAX);
    if (!command) return { ok: false, error: 'command가 필요합니다.' };
    return { ok: true, args: { command } };
  }
  if (name === 'run_goal') {
    const goal = stringArg(args.goal, 500);
    if (!goal || args.goal.length > 500) return { ok: false, error: 'goal은 1에서 500자 사이여야 합니다.' };
    const next = { goal };
    for (const key of ['maxSteps', 'maxTokens']) {
      if (!Object.hasOwn(args, key)) continue;
      if (!Number.isSafeInteger(args[key]) || args[key] <= 0) return { ok: false, error: `${key}는 양의 안전한 정수여야 합니다.` };
      next[key] = args[key];
    }
    if (Object.hasOwn(args, 'allowedHosts')) {
      try { next.allowedHosts = normalizeMcpAllowedHosts(args.allowedHosts); } catch (err) { return { ok: false, error: err.message }; }
    }
    if (Object.hasOwn(args, 'resultSchema')) {
      const checked = validateResultSchema(args.resultSchema);
      if (!checked.ok) return { ok: false, error: checked.error };
      next.resultSchema = checked.schema;
    }
    return { ok: true, args: next };
  }
  if (name === 'cancel_run') {
    if (!Object.hasOwn(args, 'runId')) return { ok: true, args: {} };
    const runId = stringArg(args.runId, 100);
    if (!runId || args.runId.length > 100) return { ok: false, error: 'runId는 1에서 100자 사이의 문자열이어야 합니다.' };
    return { ok: true, args: { runId } };
  }
  if (name === 'get_run_history') {
    const next = {};
    if (args.query != null) {
      if (typeof args.query !== 'string' || args.query.trim().length > QUERY_MAX) {
        return { ok: false, error: 'query가 너무 깁니다.' };
      }
      next.query = args.query.trim();
    }
    if (args.threadId != null) {
      const threadId = stringArg(args.threadId, THREAD_ID_MAX);
      if (!threadId || !THREAD_ID_PATTERN.test(threadId)) return { ok: false, error: 'threadId 형식이 올바르지 않습니다.' };
      next.threadId = threadId;
    }
    if (args.limit != null) {
      const limit = args.limit;
      if (!Number.isInteger(limit) || limit < 1 || limit > HISTORY_LIMIT_MAX) {
        return { ok: false, error: `limit는 1에서 ${HISTORY_LIMIT_MAX} 사이의 정수여야 합니다.` };
      }
      next.limit = limit;
    }
    return { ok: true, args: next };
  }
  return { ok: true, args: {} };
}

export function historyLimit(value) {
  return Number.isInteger(value) && value >= 1 && value <= HISTORY_LIMIT_MAX ? value : HISTORY_LIMIT_DEFAULT;
}

export function isRpcMessageObject(message) {
  return Boolean(message) && typeof message === 'object' && !Array.isArray(message);
}

export async function handleMcpRpc(message, { callTool, onProgress } = {}) {
  if (!isRpcMessageObject(message)) {
    return rpcError(null, -32600, 'Invalid Request');
  }
  const id = Object.prototype.hasOwnProperty.call(message, 'id') ? message.id : undefined;
  const notification = id === undefined;
  if (message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return notification ? null : rpcError(id, -32600, 'Invalid Request');
  }
  if (notification) return null;
  if (message.method === 'initialize') {
    const version = negotiateProtocolVersion(message.params?.protocolVersion);
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: version,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
        instructions: MCP_INSTRUCTIONS,
      },
    };
  }
  if (message.method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (message.method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
  }
  if (message.method === 'tools/call') {
    const name = message.params?.name;
    const validated = validateToolArguments(name, message.params?.arguments);
    if (!validated.ok) return rpcError(id, -32602, validated.error);
    const token = message.params?._meta?.progressToken;
    if (token !== undefined && typeof token !== 'string' && !(typeof token === 'number' && Number.isFinite(token))) {
      return rpcError(id, -32602, 'progressToken must be a string or finite number');
    }
    let lastProgress = -Infinity;
    try {
      const outcome = await callTool(name, validated.args, {
        onProgress: token !== undefined && typeof onProgress === 'function'
          ? (status) => {
            const progress = Number(status.step);
            if (!Number.isFinite(progress) || progress <= lastProgress) return;
            lastProgress = progress;
            onProgress({
              jsonrpc: '2.0',
              method: 'notifications/progress',
              params: { progressToken: token, progress, message: status.statusText },
            });
          }
          : undefined,
      });
      if (!outcome?.ok) return toolError(id, outcome?.error || '요청이 거절되었습니다.');
      return toolSuccess(id, outcome.result);
    } catch (err) {
      return toolError(id, err?.message || '요청을 처리하지 못했습니다.');
    }
  }
  return rpcError(id, -32601, `Method not found: ${message.method}`);
}
