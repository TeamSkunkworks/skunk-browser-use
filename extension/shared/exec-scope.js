export const EXEC_SCOPES = Object.freeze(['read-only', 'browser', 'local-read', 'full']);

export const DEFAULT_EXEC_SCOPE = 'browser';

export const READ_ONLY_ACTIONS = Object.freeze([
  'snapshot',
  'read',
  'extract_table',
  'get_read_result',
  'find',
  'find_search',
  'list_tabs',
  'list_tools',
  'read_console',
  'read_network',
  'wait',
  'scroll',
  'hover',
  'done',
]);

export const LOCAL_READ_ACTIONS = Object.freeze(['system_info', 'list_dir', 'read_file']);
const LOCAL_WRITE_ACTIONS = Object.freeze(['write_file', 'shell']);

export const LOCAL_ACTIONS = Object.freeze([...LOCAL_READ_ACTIONS, ...LOCAL_WRITE_ACTIONS]);

const LOCAL_ACTIONS_BY_SCOPE = Object.freeze({
  'read-only': Object.freeze([]),
  browser: Object.freeze([]),
  'local-read': LOCAL_READ_ACTIONS,
  full: LOCAL_ACTIONS,
});

export function normalizeExecScope(value) {
  return EXEC_SCOPES.includes(value) ? value : DEFAULT_EXEC_SCOPE;
}

export const IMAGE_ATTACHMENT_SCOPE_MESSAGE = '이미지 첨부는 로컬 조회 또는 전체 허용 범위에서만 쓸 수 있습니다. 실행 범위를 바꾸거나 첨부를 뺀 뒤 다시 보내 주세요.';

export function imageAttachmentsAllowed(scope) {
  return isWiderScope(scope, DEFAULT_EXEC_SCOPE);
}

export function localActionsFor(scope) {
  return LOCAL_ACTIONS_BY_SCOPE[normalizeExecScope(scope)];
}

export function isWiderScope(next, current) {
  return EXEC_SCOPES.indexOf(normalizeExecScope(next)) > EXEC_SCOPES.indexOf(normalizeExecScope(current));
}
