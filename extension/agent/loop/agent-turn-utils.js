import { t } from '../../shared/i18n.js';
import { agentCliName } from '../../shared/agent-backend.js';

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
export const TURN_HANDLED = null;
export const GUARD_PASSED = undefined;

export function pauseAndRestoreTurn(loop, skip, stepBackup, restoreOptions) {
  skip('paused');
  loop.restoreStepState(stepBackup, restoreOptions);
  return TURN_HANDLED;
}

export async function guardUnmeteredContinuation(loop, snapshot, unavailable, { skip, stepBackup, lastResults, skipOnDecline }) {
  if (!await loop.confirmUnmeteredContinuation(unavailable)) {
    if (skipOnDecline) skip(skipOnDecline);
    if (loop.isStopped) return TURN_STOPPED;
    return { result: loop.failStepQuery(snapshot, unavailable) };
  }
  if (loop.pendingUserNote) {
    return pauseAndRestoreTurn(loop, skip, stepBackup, { lastResults });
  }
  return GUARD_PASSED;
}

export function handleQueryError(loop, error) {
  if (error?.outcome === 'stopped') {
    loop.stop(error.message);
    return TURN_STOPPED;
  }
  throw new Error(t('run.queryFailed', { cli: agentCliName(loop.backend), error: error.message }));
}

export async function discardStaleDocument(loop, document, snapshot, { skip, discardObservation, stepBackup, restoreOptions, beforeDiscard }) {
  if (!document || await loop.observationDocumentMatches(document)) return GUARD_PASSED;
  skip('stale_document');
  if (beforeDiscard) {
    const preDiscard = await beforeDiscard();
    if (preDiscard !== GUARD_PASSED) return preDiscard;
  }
  if (await discardObservation()) return { result: loop.failStepQuery(snapshot, DOCUMENT_CHANGE_LIMIT_REASON) };
  if (loop.isStopped) return TURN_STOPPED;
  loop.restoreStepState(stepBackup, restoreOptions);
  return TURN_HANDLED;
}
