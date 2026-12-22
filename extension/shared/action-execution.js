export const QUERY_ACTION_HISTORY_LIMIT = 8;

const codesByStatus = new Map([
  ['executed', new Set([
    'success', 'recovered', 'action_failed', 'covered', 'not_found', 'not_visible',
    'out_of_view', 'not_enabled', 'missing_ref', 'context_destroyed', 'tab_closed',
    'tab_not_found', 'dialog_open', 'needs_checked', 'value_rejected', 'mcp_host_not_allowed',
    'submit_destination_changed', 'aborted', 'time_limit',
  ])],
  ['skipped', new Set([
    'stale_document', 'needs_confirm', 'confirmation_stopped', 'user_skipped', 'blocked', 'paused', 'stopped',
    'approval_changed', 'scope_blocked', 'observation_failed', 'dialog_open', 'budget_limit', 'tab_changed', 'user_note',
  ])],
  ['reobserve', new Set(['action_failed', 'stale_document', 'skipped'])],
]);

export function actionFailureCode(reason) {
  return codesByStatus.get('executed').has(reason) && reason !== 'success' && reason !== 'recovered'
    ? reason : 'action_failed';
}

export function supportActionExecution(data) {
  if (!codesByStatus.get(data?.status)?.has(data.code)) return undefined;
  const out = { status: data.status, code: data.code };
  if (Number.isSafeInteger(data.batchIndex) && data.batchIndex >= 0) out.batchIndex = data.batchIndex;
  return out;
}
