import { ACTION_RESULT_CAP, JAVASCRIPT_RESULT_MAX, JAVASCRIPT_RESULT_MIN } from '../../extension/agent/page-tools.js';
import { LOCAL_READ_ACTIONS, READ_ONLY_ACTIONS, localActionsFor, normalizeExecScope } from '../../extension/shared/exec-scope.js';
import { mcpGoalActionTypeError } from '../../extension/mcp/mcp-policy.js';

export const BATCH_ACTIONS = new Set([
  'click',
  'click_at',
  'double_click',
  'right_click',
  'type',
  'form_input',
  'press_key',
  'hover',
  'scroll',
  'wait',
  'drag',
  'upload',
]);

export const MAX_BATCH_ACTIONS = 10;

const ACTION_PROPERTIES = {
  action: {
    type: 'string',
    enum: ['snapshot', 'click', 'click_at', 'double_click', 'right_click', 'drag', 'type', 'form_input', 'upload', 'scroll', 'press_key', 'hover', 'navigate', 'find', 'list_tabs', 'switch_tab', 'new_tab', 'close_tab', 'javascript', 'read_console', 'read_network', 'save_pdf', 'save_download', 'dialog', 'read', 'extract_table', 'get_read_result', 'wait', 'history', 'find_search', 'list_tools', 'call_tool', 'batch', 'done', 'plan'],
  },
  reason: { type: 'string', description: 'Brief internal rationale for choosing this action' },
  ref: { type: 'integer' },
  text: { type: 'string' },
  url: { type: 'string' },
  press_enter: { type: 'boolean' },
  append: { type: 'boolean' },
  key: { type: 'string' },
  modifiers: { type: 'array', items: { type: 'string' } },
  direction: { type: 'string', enum: ['down', 'up', 'left', 'right'] },
  amount: { type: 'integer' },
  message: { type: 'string', description: 'User-facing answer, summary, or completion message when action is done' },
  goalAchieved: { type: 'boolean', description: 'Required for done: true only if the entire user goal was achieved; false if blocked, unable to verify completion, or only partially completed' },
  followups: { type: 'array', maxItems: 3, items: { type: 'string' }, description: `Optional next requests the user may want to ask, only when action is done. Write each one in the voice of the user as a direct first-person request the user would send to you, e.g. Korean '다른 실행의 아티팩트도 이어서 지워줘' or '계정 Actions storage 사용량을 다시 확인해줘', English 'Delete the artifacts from the other runs too'. Never write one as the assistant asking the user, such as '~할까요?' or 'Would you like me to ...?', because clicking it puts it verbatim into the prompt input` },
  x: { type: 'integer' },
  y: { type: 'integer' },
  query: { type: 'string' },
  option: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
  checked: { type: 'boolean' },
  tabId: { type: 'integer' },
  id: { type: 'string' },
  code: { type: 'string' },
  accept: { type: 'boolean' },
  path: { type: 'string' },
  files: { type: 'array', items: { type: 'string' } },
  toRef: { type: 'integer' },
  toX: { type: 'integer' },
  toY: { type: 'integer' },
  cursor: { type: 'string' },
  maxLength: { type: 'integer', description: `Optional result length in characters. For javascript, defaults to ${ACTION_RESULT_CAP} and is clamped to ${JAVASCRIPT_RESULT_MIN}-${JAVASCRIPT_RESULT_MAX}.` },
  all: { type: 'boolean', description: 'save_download only: when true, extract and save all pages internally without returning page text to the model' },
  format: {
    type: 'string',
    enum: ['csv', 'tsv', 'json', 'md'],
    description: 'extract_table outputs tsv/json (csv and md are treated as tsv); save_download writes csv/tsv/json/md',
  },
  source: {
    type: 'string',
    enum: ['extract_table', 'read'],
    description: 'save_download only: without all, saves the last result of this run. With all:true, extracts every cursor page from the current tab and document; ref, maxRows, and maxLength apply to each page. Clipped or rendered_only tables are refused, and the 2 MiB file limit still applies.',
  },
  maxRows: { type: 'integer' },
  timeoutMs: { type: 'integer' },
  state: { type: 'string', enum: ['visible', 'hidden'] },
  go: { type: 'string', enum: ['back', 'forward', 'reload'] },
  tool: { type: 'string' },
  args: { type: 'object' },
  landscape: { type: 'boolean' },
  printBackground: { type: 'boolean' },
  filename: { type: 'string' },
  maxBytes: { type: 'integer' },
};

const LOCAL_PROPERTIES = {
  content: { type: 'string' },
  command: { type: 'string' },
  cwd: { type: 'string' },
};

const DESKTOP_PROPERTIES = {
  button: { type: 'string', enum: ['left', 'right', 'middle'] },
  count: { type: 'integer', enum: [1, 2] },
};

export const HOISTABLE_ARG_FIELDS = Object.keys({ ...ACTION_PROPERTIES, ...LOCAL_PROPERTIES, ...DESKTOP_PROPERTIES }).filter((key) => key !== 'action' && key !== 'args');

function actionPropertiesFor(scope) {
  if (normalizeExecScope(scope) === 'read-only') {
    return {
      ...ACTION_PROPERTIES,
      action: { ...ACTION_PROPERTIES.action, enum: [...READ_ONLY_ACTIONS, 'plan'] },
    };
  }
  const localActions = localActionsFor(scope);
  if (localActions.length === 0) return ACTION_PROPERTIES;
  return {
    ...ACTION_PROPERTIES,
    ...(normalizeExecScope(scope) === 'computer' ? DESKTOP_PROPERTIES : LOCAL_PROPERTIES),
    action: { ...ACTION_PROPERTIES.action, enum: [...ACTION_PROPERTIES.action.enum, ...localActions] },
  };
}

export function batchLocalActionsFor(scope) {
  return localActionsFor(scope).filter((name) => LOCAL_READ_ACTIONS.includes(name));
}

export function batchActionsFor(scope) {
  if (normalizeExecScope(scope) === 'read-only') return new Set();
  return new Set([...BATCH_ACTIONS, ...batchLocalActionsFor(scope)]);
}

function batchItemPropertiesFor(scope, includeDescriptions = true) {
  const properties = {
    ...ACTION_PROPERTIES,
    action: { ...ACTION_PROPERTIES.action, enum: [...batchActionsFor(scope)] },
    ...(batchLocalActionsFor(scope).length ? LOCAL_PROPERTIES : {}),
  };
  if (includeDescriptions) return properties;
  return Object.fromEntries(Object.entries(properties).map(([key, property]) => {
    const compact = { ...property };
    delete compact.description;
    return [key, compact];
  }));
}

function mcpUrlPattern(allowedHosts, includeHosts) {
  const scheme = '^[hH][tT][tT][pP][sS]?://';
  if (!includeHosts) return scheme;
  const hosts = allowedHosts.map((host) => host
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`));
  return `${scheme}(?:${hosts.join('|')})(?::[0-9]+)?(?:[/?#]|$)`;
}

function restrictMcpProperties(properties, allowedHosts) {
  const allowed = { ...properties };
  for (const name of ['code', 'path', 'files', 'source', 'all', 'tool', 'args', 'landscape', 'printBackground', 'filename', 'maxBytes', 'go', ...Object.keys(LOCAL_PROPERTIES), ...Object.keys(DESKTOP_PROPERTIES)]) {
    delete allowed[name];
  }
  allowed.action = { ...allowed.action, enum: allowed.action.enum.filter((type) => !mcpGoalActionTypeError(type, allowedHosts)) };
  allowed.url = { ...allowed.url, description: 'URL substring for wait; absolute HTTP(S) URL at an allowed host for navigate or new_tab' };
  allowed.format = { type: 'string', enum: ['tsv', 'json'], description: 'Output format for extract_table' };
  if (!mcpGoalActionTypeError('history', allowedHosts)) allowed.go = { type: 'string', enum: ['reload'] };
  return allowed;
}

export function actionSchemaFor(scope, mcpAllowedHosts, { includeHosts = true, includeBatchDescriptions = true } = {}) {
  const properties = {
    ...(mcpAllowedHosts ? restrictMcpProperties(actionPropertiesFor(scope), mcpAllowedHosts) : actionPropertiesFor(scope)),
    goalSummary: { type: 'string' },
    expectedHosts: { type: 'array', items: { type: 'string' } },
    estimatedSteps: { type: 'integer' },
  };
  if (batchActionsFor(scope).size > 0) {
    properties.actions = {
      type: 'array',
      maxItems: MAX_BATCH_ACTIONS,
      items: {
        type: 'object',
        properties: mcpAllowedHosts ? restrictMcpProperties(batchItemPropertiesFor(scope, includeBatchDescriptions), mcpAllowedHosts) : batchItemPropertiesFor(scope, includeBatchDescriptions),
        required: ['action'],
      },
    };
  }
  const destinations = mcpAllowedHosts ? properties.action.enum.filter((action) => action === 'navigate' || action === 'new_tab') : [];
  return {
    type: 'object',
    properties,
    required: ['action', 'reason'],
    ...(destinations.length ? {
      if: { properties: { action: { enum: destinations } } },
      then: { properties: { url: { pattern: mcpUrlPattern(mcpAllowedHosts, includeHosts) } }, required: ['url'] },
    } : {}),
  };
}

export const ACTION_SCHEMA = actionSchemaFor('browser');

function strictValueSchema(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema.anyOf)) {
    return { ...schema, anyOf: schema.anyOf.map((item) => strictValueSchema(item)) };
  }
  if (schema.type === 'object') {
    const properties = {};
    for (const [name, property] of Object.entries(schema.properties || {})) {
      properties[name] = strictPropertySchema(name, property);
    }
    return {
      ...schema,
      properties,
      required: Object.keys(properties),
      additionalProperties: false,
    };
  }
  if (schema.type === 'array' && schema.items) {
    return { ...schema, items: strictValueSchema(schema.items) };
  }
  return { ...schema };
}

function strictPropertySchema(name, schema) {
  if (name === 'args' && schema.type === 'object') {
    return { type: ['string', 'null'], description: 'call_tool arguments encoded as a JSON string' };
  }
  if (name === 'action') return { ...schema };
  if (Array.isArray(schema.anyOf)) {
    return { ...schema, anyOf: [...schema.anyOf.map((item) => strictValueSchema(item)), { type: 'null' }] };
  }
  if (schema.type === 'object') {
    return { anyOf: [strictValueSchema(schema), { type: 'null' }] };
  }
  if (schema.type === 'array') {
    return {
      ...schema,
      type: ['array', 'null'],
      ...(schema.items ? { items: strictValueSchema(schema.items) } : {}),
    };
  }
  return {
    ...schema,
    type: [schema.type, 'null'],
    ...(schema.enum ? { enum: [...schema.enum, null] } : {}),
  };
}

export function strictActionSchemaFor(scope, mcpAllowedHosts) {
  const { type, properties, required } = actionSchemaFor(scope, mcpAllowedHosts);
  const schema = { type, properties, required };
  delete schema.properties.goalSummary;
  delete schema.properties.expectedHosts;
  delete schema.properties.estimatedSteps;
  schema.properties.action = {
    ...schema.properties.action,
    enum: schema.properties.action.enum.filter((action) => action !== 'plan'),
  };
  return strictValueSchema(schema);
}

export function strictPlanSchema() {
  return {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['plan'] },
      goalSummary: { type: 'string', minLength: 1 },
      expectedHosts: { type: 'array', items: { type: 'string' } },
      estimatedSteps: { type: 'integer' },
      reason: { type: 'string' },
    },
    required: ['action', 'goalSummary', 'expectedHosts', 'estimatedSteps', 'reason'],
    additionalProperties: false,
  };
}
