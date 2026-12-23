import { numberLocale, t } from '../shared/i18n.js';
import { extensionRevision, MESSAGE_CONTRACT_ID } from '../build-identity.js';
import { formatTokenCount } from '../agent/run-metrics.js';
import { outcomeLabel } from '../history/run-history.js';
import { agentCliName, agentCliPathEnv } from '../shared/agent-backend.js';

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
  if (served?.denied) return ['fail', 'diag.token.denied', 'diag.token.guidance'];
  if (typeof served === 'string' && served === bridgeClient.token) return ['ok', 'diag.token.match'];
  return ['fail', 'diag.token.mismatch', 'diag.token.guidance'];
}

function localizeStatusError(status) {
  if (!status?.errorKey) return status?.error;
  const params = status.errorParams ? { ...status.errorParams } : {};
  if ('summary' in params && !params.summary) {
    params.summary = t('bridge.status.agy.noOutput');
  }
  if ('code' in params && (params.code === '' || params.code == null)) {
    params.code = t('bridge.status.agy.noExitCode');
  }
  return t(status.errorKey, params);
}

function localizeStatusDetails(status) {
  if (!status?.detailsKey) return status?.details;
  const params = status.detailsParams ? { ...status.detailsParams } : {};
  return t(status.detailsKey, params);
}

function statusGuidance(status, guidance) {
  const error = localizeStatusError(status);
  const details = localizeStatusDetails(status);
  return [...new Set([guidance, error, details].filter((value) => typeof value === 'string' && value.trim()))].join(' ');
}

export function codexModelGuidance(status) {
  if (status.backend !== 'codex' || !status.loggedIn) return '';
  if (status.modelCatalogReason === 'configuration') return t('model.codexCatalogConfiguration');
  if (status.modelCatalogReason === 'unavailable') return t('model.codexCatalogUnavailable');
  return status.defaultModel ? '' : t('model.codexDefaultUnavailable');
}

const PATH_ERROR_KEYS = {
  notFound: 'diag.agyPath.notFound',
  notExecutable: 'diag.agyPath.notExecutable',
  unsupportedWrapper: 'diag.agyPath.unsupportedWrapper',
};

function cliPathRow(status, params) {
  if (!status) return statusFailedRow('agyPath', params);
  if (status.reason === 'status_timeout') return statusFailedRow('agyPath', params, 'conn.statusResponseTimeout');
  const displayPath = status.configuredPath || status.cliPath || t('diag.agyPath.unknown');
  if (!status.installed && status.reason === 'unsupported') return row('agyPath', 'skip', displayPath, '', params);
  if (!status.installed) {
    const pathErrorKey = PATH_ERROR_KEYS[status.pathError];
    const guidance = pathErrorKey
      ? t(pathErrorKey, { ...params, cliPath: displayPath })
      : t(status.reason === 'backendMismatch' ? 'conn.backendMismatch' : 'diag.agyPath.guidance', params);
    const label = status.pathError ? `${displayPath} (${status.pathError})` : displayPath;
    return row('agyPath', 'fail', label, statusGuidance(status, guidance), params);
  }
  return row('agyPath', 'ok', displayPath, '', params);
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
  const partial = latest.totalTokensPartial;
  return row('usage', 'ok', t(partial ? 'diag.usage.minimum' : 'diag.usage.value', {
    tokens: partial ? latest.totalTokens.toLocaleString(numberLocale()) : formatTokenCount(latest.totalTokens),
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
  const partial = manual.lastTurnTokensPartial;
  const value = t(partial ? 'diag.budget.minimum' : 'diag.budget.used', {
    used: partial ? used.toLocaleString(numberLocale()) : formatTokenCount(used),
    budget: formatTokenCount(tokenBudget),
  });
  if (used >= tokenBudget) return row('budget', 'warn', value, t('diag.budget.atLimitGuidance'));
  if (used >= tokenBudget * BUDGET_WARN_RATIO) return row('budget', 'warn', value, t('diag.budget.nearGuidance'));
  return partial ? row('budget', 'skip', value, t('diag.budget.partialGuidance')) : row('budget', 'ok', value);
}
const SAFE_REVISION = /^[a-f0-9]{12}$/;

function shownRevision(value, unknown) {
  return typeof value === 'string' && SAFE_REVISION.test(value) ? value : unknown;
}

function hasRevision(value) {
  return typeof value === 'string' && SAFE_REVISION.test(value);
}

function formatIdentityRow(status, { loadedRevision, connected = true } = {}) {
  const unknown = t('diag.build.unknown');
  const extensionShown = shownRevision(loadedRevision, unknown);
  const extensionValid = hasRevision(loadedRevision);
  if (!connected) {
    return {
      key: 'build',
      label: t('diag.row.build'),
      state: 'skip',
      value: t('diag.build.extensionOnly', { extension: extensionShown }),
      guidance: '',
    };
  }
  const bridgeShown = shownRevision(status?.bridgeRevision, unknown);
  const bridgeValid = hasRevision(status?.bridgeRevision);
  const remoteContract = status?.messageContract;
  const contractMismatch = typeof remoteContract === 'string' && remoteContract !== MESSAGE_CONTRACT_ID;
  const extensionStale = extensionValid
    && hasRevision(status?.extensionSourceRevision)
    && status.extensionSourceRevision !== loadedRevision;
  const bridgeStale = bridgeValid
    && hasRevision(status?.bridgeSourceRevision)
    && status.bridgeSourceRevision !== status.bridgeRevision;
  const bridgeUnknown = !bridgeValid || typeof remoteContract !== 'string';
  const extensionUnknown = !extensionValid;
  let state = 'ok';
  let guidance = '';
  if (contractMismatch) {
    state = 'fail';
    guidance = t('diag.build.contractMismatch');
  } else if (bridgeUnknown && extensionUnknown) {
    state = 'warn';
    guidance = t('diag.build.unknownBoth');
  } else if (bridgeUnknown) {
    state = 'warn';
    guidance = t('diag.build.unknownBridge');
  } else if (extensionUnknown) {
    state = 'warn';
    guidance = t('diag.build.unknownExtension');
  } else if (extensionStale || bridgeStale) {
    state = 'warn';
    guidance = extensionStale && bridgeStale
      ? t('diag.build.bothStale')
      : extensionStale ? t('diag.build.extensionStale') : t('diag.build.bridgeStale');
  }
  return {
    key: 'build',
    label: t('diag.row.build'),
    state,
    value: t('diag.build.value', { extension: extensionShown, bridge: bridgeShown }),
    guidance,
  };
}

async function readLoadedRevision() {
  try {
    return await extensionRevision();
  } catch {
    return null;
  }
}

export async function buildIdentityRow(status, options = {}) {
  const loadedRevision = options.loadedRevision === undefined
    ? await readLoadedRevision()
    : options.loadedRevision;
  return formatIdentityRow(status, { ...options, loadedRevision });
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
  const [[tokenState, tokenValueKey, tokenGuidanceKey], run, loadedRevision] = await Promise.all([
    tokenStatus(bridgeClient, fetchBridgeToken, connected),
    readRuns(historyStore),
    readLoadedRevision(),
  ]);
  return {
    connected,
    rows: () => [
      bridgeRow(connected, extensionId),
      formatIdentityRow(connected ? status : undefined, { loadedRevision, connected }),
      row('token', tokenState, t(tokenValueKey), tokenGuidanceKey ? t(tokenGuidanceKey) : ''),
      connected ? cliPathRow(status, params) : skippedRow('agyPath', params),
      connected ? cliLoginRow(status, params) : skippedRow('agyLogin', params),
      usageRow(run),
      budgetRow(run, tokenBudget),
    ],
  };
}

const COPYABLE_TOKEN_PATTERN = /\b(?:npm start|bridge\/secret\.token|[a-p]{32})\b/g;

export function createInlineCopyButton(value, { label = t('diag.copy'), doc = document } = {}) {
  const button = doc.createElement('button');
  button.type = 'button';
  button.className = 'btn btn-secondary btn-sm inline-copy-btn';
  button.textContent = label;
  button.setAttribute('aria-label', t('diag.copyValueAria', { value }));
  button.onclick = async () => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard_unavailable');
      await navigator.clipboard.writeText(value);
      button.textContent = t('diag.copied');
    } catch {
      button.textContent = t('diag.copyFailed');
    }
    setTimeout(() => {
      button.textContent = label;
    }, 1500);
  };
  return button;
}

function appendGuidanceWithCopy(container, text, doc) {
  const hint = doc.createElement('div');
  hint.className = 'row-hint';
  hint.textContent = text;
  container.append(hint);
  const matches = [...new Set(text.match(COPYABLE_TOKEN_PATTERN) || [])];
  if (matches.length === 0) return;
  const actions = doc.createElement('div');
  actions.className = 'diag-copy-actions';
  for (const value of matches) {
    actions.append(createInlineCopyButton(value, { label: t('diag.copyValue', { value }), doc }));
  }
  container.append(actions);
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
    appendGuidanceWithCopy(detail, item.guidance, doc);
  }

  tr.append(label, stateCell, detail);
  return tr;
}

export function renderDiagnosticRows(tbody, rows, doc = document) {
  tbody.replaceChildren(...rows.map((item) => diagnosticRow(item, doc)));
}
