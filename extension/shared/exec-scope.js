import { t } from './i18n.js';

export const EXEC_SCOPES = Object.freeze(['read-only', 'browser', 'local-read', 'full', 'computer']);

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

export const DESKTOP_ACTIONS = Object.freeze([
  'desktop_snapshot',
  'desktop_list_windows',
  'desktop_focus',
  'desktop_launch',
  'desktop_click',
  'desktop_drag',
  'desktop_scroll',
  'desktop_type',
  'desktop_key',
]);

const FILE_AND_SHELL_ACTIONS = Object.freeze([...LOCAL_READ_ACTIONS, ...LOCAL_WRITE_ACTIONS]);
export const LOCAL_ACTIONS = Object.freeze([...FILE_AND_SHELL_ACTIONS, ...DESKTOP_ACTIONS]);

const LOCAL_ACTIONS_BY_SCOPE = Object.freeze({
  'read-only': Object.freeze([]),
  browser: Object.freeze([]),
  'local-read': LOCAL_READ_ACTIONS,
  full: FILE_AND_SHELL_ACTIONS,
  computer: DESKTOP_ACTIONS,
});

export function normalizeExecScope(value) {
  return EXEC_SCOPES.includes(value) ? value : DEFAULT_EXEC_SCOPE;
}

export function imageAttachmentScopeMessage() {
  return t('scope.imageAttachmentDisallowed');
}

export function imageAttachmentsAllowed(scope) {
  return isWiderScope(scope, DEFAULT_EXEC_SCOPE);
}

export function localActionsFor(scope) {
  return LOCAL_ACTIONS_BY_SCOPE[normalizeExecScope(scope)];
}

export function isWiderScope(next, current) {
  const nextScope = normalizeExecScope(next);
  const currentScope = normalizeExecScope(current);
  if (currentScope === 'read-only') return nextScope !== 'read-only';
  const currentActions = localActionsFor(currentScope);
  return localActionsFor(nextScope).some((name) => !currentActions.includes(name));
}
