import { getLocale, t } from './i18n.js';
import { extensionRevision, MESSAGE_CONTRACT_ID } from './build-identity.js';
import { formatTokenCount } from './agent/run-metrics.js';
import { outcomeLabel } from './run-history.js';
import { agentCliName, agentCliPathEnv } from './agent-backend.js';

const STATE_DOT_CLASS = Object.freeze({ ok: 'online', warn: 'warning', fail: 'offline', skip: '' });
const BUDGET_WARN_RATIO = 0.8;
const LOGIN_FAILURE_KEYS = Object.freeze({
  notLoggedIn: ['diag.login.notLoggedIn', 'diag.login.guidance'],
  timeout: ['diag.login.timeout', 'diag.login.timeoutGuidance'],
  noModels: ['diag.login.noModels', 'diag.login.noModelsGuidance'],
  unsupported: ['diag.login.unsupported', 'conn.unsupported.text'],
  incompatible: ['diag.login.unsupported', 'conn.incompatible.text'],
  backendMismatch: ['conn.backendMismatch', 'diag.status.guidance'],
});

const row = (key, state, value, guidance = '', params) => ({ key, label: t(`diag.row.${key}`, params), state, value, guidance });
const skippedRow = (key, params) => row(key, 'skip', t('diag.skip.needBridge'), '', params);
const statusFailedRow = (key, params, valueKey = 'diag.status.failed') => row(key, 'fail', t(valueKey), t('diag.status.guidance'), params);
const recency = (entry) => Number(entry.updatedAt) || Number(entry.startedAt) || 0;

async function connectBridge(bridgeClient, connect) {
  if (bridgeClient.isConnected) return true;
  try {
    return Boolean(await connect());
  } catch {
    return false;
  }
}

function bridgeRow(connected, extensionId) {
  return connected
    ? row('bridge', 'ok', t('diag.bridge.connected'))
    : row('bridge', 'fail', t('diag.bridge.disconnected'), `${t('diag.bridge.guidance')} ${t('diag.bridge.extensionId', { extensionId })}`);
}

async function tokenStatus(bridgeClient, fetchBridgeToken, connected) {
  if (connected) return ['ok', 'diag.token.match'];
  let served;
  try {
    served = await fetchBridgeToken();
  } catch {
    served = null;
  }
  if (served === null) return ['skip', 'diag.token.unknown'];
  if (served?.denied) return ['fail', 'diag.token.denied'];
  if (typeof served === 'string' && served === bridgeClient.token) return ['ok', 'diag.token.match'];
  return ['fail', 'diag.token.mismatch', 'diag.token.guidance'];
}

function statusGuidance(status, guidance) {
  return [...new Set([guidance, status.error, status.details].filter((value) => typeof value === 'string' && value.trim()))].join(' ');
}

export function codexModelGuidance(status) {
  if (status.backend !== 'codex' || !status.loggedIn) return '';
  if (status.modelCatalogReason === 'configuration') return t('model.codexCatalogConfiguration');
  if (status.modelCatalogReason === 'unavailable') return t('model.codexCatalogUnavailable');
  return status.defaultModel ? '' : t('model.codexDefaultUnavailable');
}

function cliPathRow(status, params) {
  if (!status) return statusFailedRow('agyPath', params);
  if (status.reason === 'status_timeout') return statusFailedRow('agyPath', params, 'conn.statusResponseTimeout');
  const path = (status.backend && status.backend !== 'agy' ? status.cliPath : status.agyPath || status.cliPath) || t('diag.agyPath.unknown');
  if (!status.installed && status.reason === 'unsupported') return row('agyPath', 'skip', path, '', params);
  if (!status.installed) {
    const guidance = t(status.reason === 'backendMismatch' ? 'conn.backendMismatch' : 'diag.agyPath.guidance', params);
    return row('agyPath', 'fail', path, statusGuidance(status, guidance), params);
  }
  return row('agyPath', 'ok', path, '', params);
}

function cliLoginRow(status, params) {
  if (!status) return statusFailedRow('agyLogin', params);
  if (status.reason === 'status_timeout') return statusFailedRow('agyLogin', params, 'conn.statusResponseTimeout');
  if (status.loggedIn) {
    const count = status.availableModels?.length ?? 0;
    const defaultModel = status.backend === 'codex' && status.defaultModel;
    const value = defaultModel
      ? t('diag.login.namedDefault', { model: defaultModel })
      : count || !status.backend || status.backend === 'agy'
        ? t('diag.login.ok', { count })
        : t('diag.login.cliDefault');
    return row('agyLogin', 'ok', value, statusGuidance(status, codexModelGuidance(status)), params);
  }
  if (!status.installed && !['backendMismatch', 'unsupported'].includes(status.reason)) {
    return row('agyLogin', 'skip', t('diag.login.skipNotInstalled', params), '', params);
  }
  const [valueKey, guidanceKey] = LOGIN_FAILURE_KEYS[status.reason] || ['diag.login.error', 'diag.login.errorGuidance'];
  return row('agyLogin', 'fail', t(valueKey, params), statusGuidance(status, t(guidanceKey, params)), params);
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
  if (status === 'off') return row('budget', 'skip', t('diag.usage.historyOff'));
  if (status === 'error') return row('budget', 'skip', t('diag.usage.readFailed'));
  const used = manual?.lastTurnTokens;
  if (!Number.isFinite(used)) {
    return row('budget', 'skip', t('diag.budget.noUsage', { budget: formatTokenCount(tokenBudget) }));
  }
  const value = t('diag.budget.used', { used: formatTokenCount(used), budget: formatTokenCount(tokenBudget) });
  if (used >= tokenBudget) return row('budget', 'warn', value, t('diag.budget.atLimitGuidance'));
  if (used >= tokenBudget * BUDGET_WARN_RATIO) return row('budget', 'warn', value, t('diag.budget.nearGuidance'));
  return row('budget', 'ok', value);
}
const SAFE_REVISION = /^[a-f0-9]{12}$/;

function buildCopy(english) {
  if (english) {
    return {
      label: 'Build',
      unknown: 'unknown',
      value: (extensionBuild, bridgeBuild) => `extension ${extensionBuild} · bridge ${bridgeBuild}`,
      contractMismatch: 'The message contract does not match, so the two sides cannot talk. Install the same build, then reload the extension and restart the bridge.',
      unknownBridge: 'The bridge build could not be read. Restart the bridge.',
      extensionStale: 'The loaded extension does not match the sources the bridge has. Reload the extension.',
      bridgeStale: 'The running bridge does not match the bridge sources on disk. Restart the bridge.',
      bothStale: 'The extension and the bridge are both behind their sources. Reload the extension and restart the bridge.',
    };
  }
  return {
    label: '빌드',
    unknown: '알 수 없음',
    value: (extensionBuild, bridgeBuild) => `확장 프로그램 ${extensionBuild} · 브리지 ${bridgeBuild}`,
    contractMismatch: '메시지 계약이 맞지 않아 서로 통신할 수 없습니다. 같은 설치로 맞춘 다음 확장 프로그램을 새로고침하고 브리지를 다시 시작하세요.',
    unknownBridge: '브리지 빌드를 확인하지 못했습니다. 브리지를 다시 시작하세요.',
    extensionStale: '불러온 확장 프로그램이 브리지가 가진 소스와 다릅니다. 확장 프로그램을 새로고침하세요.',
    bridgeStale: '실행 중인 브리지가 디스크의 브리지 소스와 다릅니다. 브리지를 다시 시작하세요.',
    bothStale: '확장 프로그램과 브리지가 모두 소스보다 이전입니다. 확장 프로그램을 새로고침하고 브리지를 다시 시작하세요.',
  };
}

function shownRevision(value, unknown) {
  return typeof value === 'string' && SAFE_REVISION.test(value) ? value : unknown;
}

export async function buildIdentityRow(status) {
  const copy = buildCopy(getLocale() === 'en');
  let loaded = null;
  try {
    loaded = await extensionRevision();
  } catch {
    loaded = null;
  }
  const extensionShown = shownRevision(loaded, copy.unknown);
  const bridgeShown = shownRevision(status?.bridgeRevision, copy.unknown);
  const remoteContract = status?.messageContract;
  const contractMismatch = typeof remoteContract === 'string' && remoteContract !== MESSAGE_CONTRACT_ID;
  const extensionStale = SAFE_REVISION.test(loaded)
    && SAFE_REVISION.test(status?.extensionSourceRevision)
    && status.extensionSourceRevision !== loaded;
  const bridgeStale = SAFE_REVISION.test(status?.bridgeRevision)
    && SAFE_REVISION.test(status?.bridgeSourceRevision)
    && status.bridgeSourceRevision !== status.bridgeRevision;
  let state = 'ok';
  let guidance = '';
  if (contractMismatch) {
    state = 'fail';
    guidance = copy.contractMismatch;
  } else if (bridgeShown === copy.unknown || typeof remoteContract !== 'string') {
    state = 'warn';
    guidance = copy.unknownBridge;
  } else if (extensionStale || bridgeStale) {
    state = 'warn';
    guidance = extensionStale && bridgeStale
      ? copy.bothStale
      : extensionStale ? copy.extensionStale : copy.bridgeStale;
  }
  return {
    key: 'build',
    label: copy.label,
    state,
    value: copy.value(extensionShown, bridgeShown),
    guidance,
  };
}


export async function runConnectionDiagnostics({
  bridgeClient,
  connect,
  fetchBridgeToken,
  extensionId,
  checkStatus,
  historyStore,
  backend,
  tokenBudget = null,
  force = false,
}) {
  const connected = await connectBridge(bridgeClient, connect);
  let status = connected ? await checkStatus({ force }) : undefined;
  if (connected && !status) status = await checkStatus({ force: false });
  const cliBackend = status?.backend || backend;
  const params = { cli: agentCliName(cliBackend), pathEnv: agentCliPathEnv(cliBackend) };
  const [[tokenState, tokenValueKey, tokenGuidanceKey], run] = await Promise.all([
    tokenStatus(bridgeClient, fetchBridgeToken, connected),
    readRuns(historyStore),
  ]);
  const identity = await buildIdentityRow(connected ? status : undefined);
  return {
    connected,
    rows: () => [
      bridgeRow(connected, extensionId),
      identity,
      row('token', tokenState, t(tokenValueKey), tokenGuidanceKey ? t(tokenGuidanceKey) : ''),
      connected ? cliPathRow(status, params) : skippedRow('agyPath', params),
      connected ? cliLoginRow(status, params) : skippedRow('agyLogin', params),
      usageRow(run),
      budgetRow(run, tokenBudget),
    ],
  };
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
