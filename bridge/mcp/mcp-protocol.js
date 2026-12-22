import packageInfo from '../../package.json' with { type: 'json' };
import { normalizeMcpAllowedHosts } from '../../extension/mcp/mcp-policy.js';
import { validateResultSchema } from '../../extension/shared/result-schema.js';
import { HISTORY_DETAIL_MAX_LENGTH_DEFAULT, HISTORY_DETAIL_MAX_LENGTH_MAX, HISTORY_DETAIL_MAX_LENGTH_MIN, HISTORY_LIMIT_DEFAULT, HISTORY_LIMIT_MAX, rpcError } from '../../extension/mcp/mcp-shared.js';

export const MCP_PROTOCOL_VERSIONS = Object.freeze(['2024-11-05', '2025-03-26', '2025-06-18']);
export const MCP_SERVER_NAME = 'agy-browser-use';
export const MCP_SERVER_VERSION = packageInfo.version;
export const MCP_TOOL_NAMES = Object.freeze(['list_shortcuts', 'run_shortcut', 'run_goal', 'cancel_run', 'get_run_status', 'get_run_history', 'observe_current_tab']);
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
const THREAD_ID_PATTERN = /^[bh]_\d+_[a-z0-9]+$/;

export const MCP_TOOLS = Object.freeze([
  {
    name: 'list_shortcuts',
    description: '저장된 단축어의 명령, 제목, 자리표시자 이름과 기본값 유무만 조회합니다. 프롬프트 본문과 기본값은 반환하지 않습니다. 실행하지 않고 실행 잠금을 잡지 않습니다. 단축어가 바뀌어도 알림은 오지 않으니 다시 조회하세요.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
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
    description: '현재 실행 상태만 조회합니다. 페이지 내용이나 목표를 반환하지 않고 실행 잠금을 잡지 않습니다. 시간 초과된 이전 실행의 종료 확인을 기다리는 중이면 `stopPending: true`가 함께 반환됩니다.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_run_history',
    description: '사이드 패널에 저장된 실행 기록을 조회합니다. 실행을 시작하지 않고 실행 잠금을 잡지 않습니다. 저장된 값은 이미 마스킹된 기록입니다. threadId로 연 상세는 한 번에 일부만 돌려주며 pagination.nextCursor를 cursor로 넘겨 나머지를 이어서 읽습니다.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '목표 텍스트 검색어. 비우면 최근 기록입니다.' },
        threadId: { type: 'string', description: '한 대화의 id. 있으면 query보다 우선합니다.' },
        limit: { type: 'integer', minimum: 1, maximum: HISTORY_LIMIT_MAX, description: `목록에서 돌려줄 대화 개수. 1에서 ${HISTORY_LIMIT_MAX}, 기본 ${HISTORY_LIMIT_DEFAULT}. 상세 조회에서는 무시합니다.` },
        cursor: { type: 'string', description: '상세 조회 이어 읽기 커서. 앞 응답 pagination.nextCursor를 그대로 넣습니다. 없으면 첫 페이지입니다. threadId가 있을 때만 적용합니다.' },
        maxLength: { type: 'integer', minimum: HISTORY_DETAIL_MAX_LENGTH_MIN, maximum: HISTORY_DETAIL_MAX_LENGTH_MAX, description: `상세 응답 한 페이지의 최대 글자 수. ${HISTORY_DETAIL_MAX_LENGTH_MIN}에서 ${HISTORY_DETAIL_MAX_LENGTH_MAX}, 기본 ${HISTORY_DETAIL_MAX_LENGTH_DEFAULT}. threadId가 있을 때만 적용합니다.` },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'observe_current_tab',
    description: '현재 탭의 주소, 제목, 본문, 요소를 읽습니다. 클릭·입력·이동은 하지 않습니다. 실행 중이면 거절되고, 화면 캡처는 반환하지 않습니다. `truncated`는 출력이 상한에 걸린 경우만 뜻하고, 페이지를 부분적으로만 읽었는지는 `observationIncomplete`와 읽지 못한 프레임 수 `unreadFrameCount`로 확인합니다.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
]);

const MCP_INSTRUCTIONS = [
  'Open the agy-browser-use side panel before calling tools.',
  'Only list_shortcuts, run_shortcut, run_goal, cancel_run, get_run_status, get_run_history, and observe_current_tab are available.',
  'list_shortcuts and prompts/list return command, title, and placeholder names only. Prompt bodies and placeholder defaults are not exported. prompts.listChanged is false; list again after shortcut changes.',
  'Runs use browser scope, appear in the panel, and only one run may be active. Goals without allowedHosts stay in the current tab.',
  'For run_goal and run_shortcut, the top-level ok reports whether the goal was achieved; check outcome for the machine-readable termination reason (done, incomplete, stopped, paused_steps, paused_budget, paused_time, paused_read_chunks, paused_stall, needs_confirm, or error) and structured.ok for resultSchema validation. Check tokenUsageStatus before treating totalTokens as the full cost: unreported means usage was not reported and totalTokens 0 is only a placeholder, partial means totalTokens is the observed minimum from tokenTotalReports of steps, zero means every step explicitly reported 0, and complete means every step reported its total.',
  'Shell, file read, and file write tools are not exposed.',
  '사이드 패널이 열려 있어야 합니다. 단축어 목록은 본문 없이 조회하고, 실행은 run_shortcut으로 브라우저 범위에 고정됩니다. 한 번에 하나만 실행됩니다.',
].join(' ');

export function incomingQueryScope(scope, mcp) {
  return mcp === true ? 'browser' : scope;
}

export function negotiateProtocolVersion(version) {
  return MCP_PROTOCOL_VERSIONS.includes(version) ? version : MCP_PROTOCOL_VERSIONS[MCP_PROTOCOL_VERSIONS.length - 1];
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
    if (typeof args.command !== 'string' || args.command.length > COMMAND_MAX || !args.command.trim()) {
      return { ok: false, error: `command는 1에서 ${COMMAND_MAX}자 사이의 문자열이어야 합니다.` };
    }
    const command = args.command.trim();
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
      if (typeof args.query !== 'string') {
        return { ok: false, error: 'query는 문자열이어야 합니다.' };
      }
      if (args.query.trim().length > QUERY_MAX) {
        return { ok: false, error: `query는 ${QUERY_MAX}자 이하여야 합니다.` };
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
    if (args.cursor != null) {
      if (typeof args.cursor !== 'string') {
        return { ok: false, error: 'cursor 형식이 올바르지 않습니다.' };
      }
      const cursor = args.cursor.trim();
      if (cursor) {
        if (!/^\d{1,10}\.\d{1,10}\.[0-9a-f]{8}$/.test(cursor)) {
          return { ok: false, error: 'cursor 형식이 올바르지 않습니다.' };
        }
        next.cursor = cursor;
      }
    }
    if (args.maxLength != null) {
      const maxLength = args.maxLength;
      if (!Number.isInteger(maxLength) || maxLength < HISTORY_DETAIL_MAX_LENGTH_MIN || maxLength > HISTORY_DETAIL_MAX_LENGTH_MAX) {
        return { ok: false, error: `maxLength는 ${HISTORY_DETAIL_MAX_LENGTH_MIN}에서 ${HISTORY_DETAIL_MAX_LENGTH_MAX} 사이의 정수여야 합니다.` };
      }
      next.maxLength = maxLength;
    }
    return { ok: true, args: next };
  }
  return { ok: true, args: {} };
}

export function isRpcMessageObject(message) {
  return Boolean(message) && typeof message === 'object' && !Array.isArray(message);
}

export function isRpcRequest(message) {
  if (!isRpcMessageObject(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') return false;
  if (Object.hasOwn(message, 'id') && typeof message.id !== 'string' && !Number.isFinite(message.id)) return false;
  if (!Object.hasOwn(message, 'params')) return true;
  if (!isRpcMessageObject(message.params)) return false;
  const prototype = Object.getPrototypeOf(message.params);
  return prototype === Object.prototype || prototype === null;
}

function shortcutPromptName(command) {
  return command.startsWith('/') ? command.slice(1) : command;
}

function readShortcutSummaries(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result) || !Array.isArray(result.shortcuts)) return null;
  const summaries = [];
  for (const item of result.shortcuts) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const command = typeof item.command === 'string' ? item.command.trim() : '';
    if (!command || command.length > COMMAND_MAX) continue;
    const rawTitle = typeof item.title === 'string' ? item.title.trim() : '';
    const title = (rawTitle || command).slice(0, 200);
    let placeholders = null;
    if (Array.isArray(item.placeholders)) {
      placeholders = [];
      for (const slot of item.placeholders) {
        if (!slot || typeof slot !== 'object' || Array.isArray(slot) || typeof slot.name !== 'string') continue;
        const name = slot.name.trim().slice(0, 80);
        if (!name) continue;
        placeholders.push({ name, hasDefault: slot.hasDefault === true });
      }
    }
    summaries.push({ command, title, placeholders });
  }
  return summaries;
}

function shortcutPromptText(summary) {
  const parts = [
    `이 단축어를 실행하려면 run_shortcut 도구의 command에 ${JSON.stringify(summary.command)}를 넣어 호출하세요.`,
    '프롬프트 본문과 자리표시자 기본값은 내보내지 않습니다.',
  ];
  if (summary.placeholders == null) {
    parts.push('자리표시자를 읽지 못했습니다.');
  } else if (summary.placeholders.length) {
    const described = summary.placeholders.map((slot) => `${slot.name}(${slot.hasDefault ? '기본값 있음' : '기본값 없음'})`).join(', ');
    parts.push(`자리표시자: ${described}.`);
    const missing = summary.placeholders.filter((slot) => !slot.hasDefault).map((slot) => slot.name);
    if (missing.length) parts.push(`기본값이 없는 자리표시자가 있어 run_shortcut은 이 단축어를 거절합니다: ${missing.join(', ')}.`);
  }
  parts.push('단축어가 바뀌어도 알림은 오지 않으니 다시 조회하세요.');
  return parts.join(' ');
}

function toShortcutPrompt(summary) {
  const name = shortcutPromptName(summary.command);
  if (!name) return null;
  const prompt = {
    name,
    title: summary.title,
    description: '저장된 단축어입니다. 본문은 내보내지 않습니다. 실행은 run_shortcut을 사용하세요.',
  };
  if (Array.isArray(summary.placeholders) && summary.placeholders.length) {
    prompt.arguments = summary.placeholders.map((slot) => ({
      name: slot.name,
      description: slot.hasDefault
        ? '기본값이 있습니다. 기본값은 내보내지 않으며 run_shortcut은 값을 받지 않습니다.'
        : '기본값이 없습니다. run_shortcut은 값을 받지 않으므로 이 단축어는 거절됩니다.',
      required: false,
    }));
  }
  return prompt;
}

function shortcutPrompts(summaries) {
  const seen = new Set();
  const prompts = [];
  for (const summary of summaries) {
    const prompt = toShortcutPrompt(summary);
    if (!prompt) continue;
    const key = prompt.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    prompts.push(prompt);
  }
  return prompts;
}

function findShortcutSummary(summaries, name) {
  const wanted = name.trim().toLowerCase();
  const command = wanted.startsWith('/') ? wanted : `/${wanted}`;
  return summaries.find((item) => item.command.toLowerCase() === command || shortcutPromptName(item.command).toLowerCase() === wanted) || null;
}

function promptCursorError(params) {
  if (!params || params.cursor == null || params.cursor === '') return null;
  return '지원하지 않는 cursor입니다.';
}

function promptArgumentsError(params) {
  if (!params || params.arguments == null) return null;
  const args = params.arguments;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return 'arguments는 문자열 맵이어야 합니다.';
  for (const value of Object.values(args)) {
    if (typeof value !== 'string') return 'arguments는 문자열 맵이어야 합니다.';
  }
  return null;
}

async function loadShortcutSummaries(callTool) {
  if (typeof callTool !== 'function') return { ok: false, error: '요청을 처리하지 못했습니다.' };
  try {
    const outcome = await callTool('list_shortcuts', {});
    if (!outcome?.ok) return { ok: false, error: outcome?.error || '요청이 거절되었습니다.' };
    const summaries = readShortcutSummaries(outcome.result);
    if (!summaries) return { ok: false, error: '단축어 목록을 읽지 못했습니다.' };
    return { ok: true, summaries };
  } catch (err) {
    return { ok: false, error: err?.message || '요청을 처리하지 못했습니다.' };
  }
}

export async function handleMcpRpc(message, { callTool, onProgress } = {}) {
  if (!isRpcRequest(message)) {
    return rpcError(null, -32600, 'Invalid Request');
  }
  const id = Object.prototype.hasOwnProperty.call(message, 'id') ? message.id : undefined;
  if (id === undefined) return null;
  if (message.method === 'initialize') {
    const version = negotiateProtocolVersion(message.params?.protocolVersion);
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: version,
        capabilities: { tools: { listChanged: false }, prompts: { listChanged: false } },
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
    let nextProgress = 0;
    let lastStep;
    let lastStatusText;
    try {
      const outcome = await callTool(name, validated.args, {
        onProgress: token !== undefined && typeof onProgress === 'function'
          ? (status) => {
            const step = Number(status?.step);
            if (!Number.isFinite(step)) return;
            if (step === lastStep && status.statusText === lastStatusText) return;
            lastStep = step;
            lastStatusText = status.statusText;
            const progress = nextProgress;
            nextProgress += 1;
            onProgress({
              jsonrpc: '2.0',
              method: 'notifications/progress',
              params: { progressToken: token, progress, message: status.statusText, _meta: { step } },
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
  if (message.method === 'prompts/list') {
    const cursorError = promptCursorError(message.params);
    if (cursorError) return rpcError(id, -32602, cursorError);
    const loaded = await loadShortcutSummaries(callTool);
    if (!loaded.ok) return rpcError(id, -32603, loaded.error);
    return { jsonrpc: '2.0', id, result: { prompts: shortcutPrompts(loaded.summaries) } };
  }
  if (message.method === 'prompts/get') {
    const name = message.params?.name;
    if (typeof name !== 'string' || !name.trim() || name.trim().length > COMMAND_MAX) {
      return rpcError(id, -32602, `prompt 이름은 1에서 ${COMMAND_MAX}자 사이여야 합니다.`);
    }
    const argumentError = promptArgumentsError(message.params);
    if (argumentError) return rpcError(id, -32602, argumentError);
    const loaded = await loadShortcutSummaries(callTool);
    if (!loaded.ok) return rpcError(id, -32603, loaded.error);
    const summary = findShortcutSummary(loaded.summaries, name);
    if (!summary) return rpcError(id, -32602, '단축어 프롬프트를 찾지 못했습니다.');
    return {
      jsonrpc: '2.0',
      id,
      result: {
        description: summary.title,
        messages: [{ role: 'user', content: { type: 'text', text: shortcutPromptText(summary) } }],
      },
    };
  }
  return rpcError(id, -32601, `Method not found: ${message.method}`);
}
