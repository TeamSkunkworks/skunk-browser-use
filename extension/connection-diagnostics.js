import { t } from './i18n.js';
import { formatTokenCount } from './agent/run-metrics.js';
import { outcomeLabel } from './run-history.js';

const STATE_DOT_CLASS = Object.freeze({ ok: 'online', warn: 'warning', fail: 'offline', skip: '' });
const BUDGET_WARN_RATIO = 0.8;
const SUCCESS_OUTCOME = 'done';
const LOGIN_FAILURE_KEYS = Object.freeze({
  notLoggedIn: ['diag.login.notLoggedIn', 'diag.login.guidance'],
  timeout: ['diag.login.timeout', 'diag.login.timeoutGuidance'],
  noModels: ['diag.login.noModels', 'diag.login.noModelsGuidance'],
});

const row = (key, state, value, guidance = '') => ({ key, label: t(`diag.row.${key}`), state, value, guidance });
const skippedRow = (key) => row(key, 'skip', t('diag.skip.needBridge'));
const statusFailedRow = (key) => row(key, 'fail', t('diag.status.failed'), t('diag.status.guidance'));
const recency = (entry) => Number(entry.updatedAt) || Number(entry.startedAt) || 0;

async function connectBridge(bridgeClient, connect) {
  if (bridgeClient.isConnected) return true;
  try {
    return Boolean(await connect());
  } catch {
    return false;
  }
}

function bridgeRow(connected) {
  return connected
    ? row('bridge', 'ok', t('diag.bridge.connected'))
    : row('bridge', 'fail', t('diag.bridge.disconnected'), t('diag.bridge.guidance'));
}

async function tokenRow(bridgeClient, fetchBridgeToken, connected) {
  if (connected) return row('token', 'ok', t('diag.token.match'));
  let served;
  try {
    served = await fetchBridgeToken();
  } catch {
    served = null;
  }
  if (served === null) return row('token', 'skip', t('diag.token.unknown'));
  if (typeof served === 'string' && served === bridgeClient.token) return row('token', 'ok', t('diag.token.match'));
  return row('token', 'fail', t('diag.token.mismatch'), t('diag.token.guidance'));
}

function agyPathRow(status) {
  if (!status) return statusFailedRow('agyPath');
  const path = status.agyPath || t('diag.agyPath.unknown');
  if (!status.installed) return row('agyPath', 'fail', path, t('diag.agyPath.guidance'));
  return row('agyPath', 'ok', path);
}

function agyLoginRow(status) {
  if (!status) return statusFailedRow('agyLogin');
  if (status.loggedIn) {
    return row('agyLogin', 'ok', t('diag.login.ok', { count: status.availableModels?.length ?? 0 }));
  }
  if (!status.installed) return row('agyLogin', 'skip', t('diag.login.skipNotInstalled'));
  const [valueKey, guidanceKey] = LOGIN_FAILURE_KEYS[status.reason] || ['diag.login.error', 'diag.login.errorGuidance'];
  return row('agyLogin', 'fail', t(valueKey), t(guidanceKey));
}

function latestEntry(entries) {
  return entries.reduce((latest, entry) => (!latest || recency(entry) > recency(latest) ? entry : latest), null);
}

async function readRuns(historyStore) {
  try {
    const { enabled } = await historyStore.getSettings();
    if (!enabled) return { status: 'off', latest: null, manual: null };
    const entries = await historyStore.list();
    const manual = entries.filter((entry) => !entry.scheduled);
    return { status: 'ok', latest: latestEntry(entries), manual: latestEntry(manual) };
  } catch {
    return { status: 'error', latest: null, manual: null };
  }
}

function usageRow({ status, latest }) {
  if (status === 'off') return row('usage', 'skip', t('diag.usage.historyOff'));
  if (status === 'error') return row('usage', 'fail', t('diag.usage.readFailed'), t('diag.usage.readFailedGuidance'));
  if (!latest) return row('usage', 'skip', t('diag.usage.noRun'));
  if (!latest.hasTokens) return row('usage', 'skip', t('diag.usage.noTokens'));
  return row('usage', 'ok', t('diag.usage.value', {
    tokens: formatTokenCount(latest.totalTokens),
    outcome: outcomeLabel(latest.outcome),
  }));
}

function budgetRow({ status, manual }, tokenBudget) {
  if (!tokenBudget) return row('budget', 'ok', t('diag.budget.none'));
  if (status === 'error') return row('budget', 'skip', t('diag.usage.readFailed'));
  const used = manual?.lastTurnTokens;
  if (!Number.isFinite(used)) {
    return row('budget', 'skip', t('diag.budget.noUsage', { budget: formatTokenCount(tokenBudget) }));
  }
  const value = t('diag.budget.used', { used: formatTokenCount(used), budget: formatTokenCount(tokenBudget) });
  if (used >= tokenBudget) {
    return manual.outcome === SUCCESS_OUTCOME
      ? row('budget', 'warn', value, t('diag.budget.doneAtLimitGuidance'))
      : row('budget', 'fail', value, t('diag.budget.exceededGuidance'));
  }
  if (used >= tokenBudget * BUDGET_WARN_RATIO) return row('budget', 'warn', value, t('diag.budget.nearGuidance'));
  return row('budget', 'ok', value);
}

export async function runConnectionDiagnostics({
  bridgeClient,
  connect,
  fetchBridgeToken,
  checkStatus,
  historyStore,
  tokenBudget = null,
  force = false,
}) {
  const connected = await connectBridge(bridgeClient, connect);
  const status = connected ? await checkStatus({ force }) : undefined;
  const [token, run] = await Promise.all([
    tokenRow(bridgeClient, fetchBridgeToken, connected),
    readRuns(historyStore),
  ]);
  return [
    bridgeRow(connected),
    token,
    connected ? agyPathRow(status) : skippedRow('agyPath'),
    connected ? agyLoginRow(status) : skippedRow('agyLogin'),
    usageRow(run),
    budgetRow(run, tokenBudget),
  ];
}

function diagnosticRow(item, doc) {
  const tr = doc.createElement('tr');

  const label = doc.createElement('th');
  label.scope = 'row';
  label.textContent = item.label;

  const stateCell = doc.createElement('td');
  const dot = doc.createElement('span');
  dot.className = 'status-dot';
  dot.setAttribute('aria-hidden', 'true');
  if (STATE_DOT_CLASS[item.state]) dot.classList.add(STATE_DOT_CLASS[item.state]);
  const stateText = doc.createElement('span');
  stateText.textContent = t(`diag.state.${item.state}`);
  stateCell.append(dot, stateText);

  const detail = doc.createElement('td');
  detail.textContent = item.value;
  if (item.guidance) {
    const hint = doc.createElement('div');
    hint.className = 'row-hint';
    hint.textContent = item.guidance;
    detail.append(hint);
  }

  tr.append(label, stateCell, detail);
  return tr;
}

export function renderDiagnosticRows(tbody, rows, doc = document) {
  tbody.replaceChildren(...rows.map((item) => diagnosticRow(item, doc)));
}
