export const DOCUMENT_CHANGE_LIMIT_REASON = '관찰 중 문서가 계속 바뀌어 작업을 중지했습니다.';

export const READ_CHUNK_ACTIONS = new Set(['read', 'extract_table']);

export const PARTIAL_READ_NOTICE = '읽기 한도에 도달해 본문이나 표를 끝까지 읽지 못했습니다.';

export function requestsMoreReadChunks(action) {
  const type = action?.action?.toLowerCase();
  return READ_CHUNK_ACTIONS.has(type) || (type === 'save_download' && action.all === true);
}

export const READ_ONLY_ACTIONS = new Set([
  'find',
  'find_search',
  'list_tabs',
  'list_tools',
  'read',
  'extract_table',
  'read_console',
  'read_network',
  'snapshot',
  'read_file',
  'list_dir',
  'system_info',
  'get_read_result',
]);

export function failureDetail(outcome) {
  if (outcome?.detail) return outcome.detail;
  if (outcome?.downloadState === 'failed') return 'download=failed';
  if (outcome?.reason === 'value_rejected' && typeof outcome.value === 'string') {
    return `value_rejected: the field holds ${JSON.stringify(outcome.value)}`;
  }
  return undefined;
}

export const TURN_STOPPED = Symbol('turn stopped');
