import { readBridgeTokenFile } from './bridge-token-file.js';
import { renderDiagnosticRows, runConnectionDiagnostics } from './connection-diagnostics.js';
import { createStatusVerifier } from './status-verifier.js';
import { modelScreenAllowed } from '../agent/media/screen-capture.js';
import { positiveTokenBudget } from '../schedule/scheduler.js';
import { agentCliName, agentCliPathEnv, normalizeAgentBackend } from '../shared/agent-backend.js';
import { t } from '../shared/i18n.js';
import { icon } from '../ui/ui-icons.js';

export const AGY_BADGE_KEYS = [
  'settings.checking',
  'agy.badge.offline',
  'conn.token.title',
  'agy.badge.notInstalled',
  'agy.badge.checkFailed',
  'diag.login.unsupported',
  'agy.badge.notLoggedIn',
  'agy.badge.loggedIn',
];

export function createConnectionController({
  state,
  dom,
  bridgeClient,
  runHistoryStore,
  callbacks,
}) {
  const bridgeSettings = { bridgePort: 8765, bridgeToken: '' };
  const bridgeOpenChecks = new WeakMap();

  function maybePrepareSession() {
    if (state.runActive || !bridgeClient.isConnected || !state.secretVaultLoaded || !state.agentState.loggedIn) return;
    const now = performance.now();
    const rawUrl = state.currentTab?.url || '';
    if (state.preparedStandby && rawUrl === state.lastPreparedUrl && now - state.lastStandbyPrepareAt < 20000) return;
    state.preparedStandby = true;
    state.lastStandbyPrepareAt = now;
    state.lastPreparedUrl = rawUrl;
    const hasSecrets = state.secretVault.entries.length > 0;
    const { backend, model, effort, supportsImages } = callbacks.selectedAgent();
    bridgeClient.prepareSession({
      backend,
      model,
      effort,
      scope: state.execScope,
      conversationId: state.conversationId,
      url: state.secretVault.redact(rawUrl),
      screenToModel: supportsImages && !hasSecrets && modelScreenAllowed({
        enabled: dom.drawerModelScreenToggle?.checked === true,
        scope: state.execScope,
        isScheduled: false,
      }),
      userInstructions: state.secretVault.redact(state.savedUserInstructions),
    });
  }

  function connectionStates() {
    const retryReconnect = t('conn.retryReconnect');
    const retryCheck = t('conn.retryCheck');
    const backend = callbacks.effectiveAgentBackend();
    const params = { cli: agentCliName(backend) };
    return {
      ready: { dot: 'online', title: t('conn.ready.title', params) },
      connecting: { dot: 'connecting', title: t('topbar.connecting') },
      offline: {
        dot: 'offline',
        title: t('conn.offline.title'),
        banner: {
          icon: 'plug',
          title: t('conn.offline.bannerTitle'),
          text: [
            t('conn.offline.textBefore'), { code: 'npm start', copy: true }, t('conn.offline.textAfter'),
            ' ', t('diag.bridge.extensionIdPrefix'), { code: chrome.runtime.id, copy: true },
          ],
          retry: retryReconnect,
        },
      },
      token: {
        dot: 'offline',
        title: t('conn.token.title'),
        banner: {
          icon: 'key',
          title: t('conn.token.bannerTitle'),
          text: [t('conn.token.textBefore'), { code: 'bridge/secret.token', copy: true }, t('conn.token.textAfter')],
          retry: retryReconnect,
        },
      },
      notInstalled: {
        dot: 'offline',
        title: t('conn.missing.title', params),
        banner: {
          icon: 'terminal',
          title: t('conn.missing.bannerTitle', params),
          text: [t('conn.missing.textBefore', params), { code: agentCliPathEnv(backend) }, t('conn.missing.textAfter')],
          retry: retryCheck,
        },
      },
      notLoggedIn: {
        dot: 'warning',
        title: t('conn.login.title', params),
        banner: { icon: 'key', title: t('conn.login.bannerTitle', params), text: [t('conn.login.text', params)], retry: retryCheck },
      },
      checkTimeout: {
        dot: 'warning',
        title: t('conn.timeout.title', params),
        banner: { icon: 'alert', title: t('conn.timeout.bannerTitle', params), text: [t('conn.timeout.text')], retry: retryCheck },
      },
      unsupported: {
        dot: 'warning',
        title: t('diag.login.unsupported'),
        banner: { icon: 'alert', title: t('conn.unsupported.title', params), text: [t('conn.unsupported.text', params)], retry: retryCheck },
      },
      incompatible: {
        dot: 'warning',
        title: t('diag.login.unsupported'),
        banner: { icon: 'alert', title: t('diag.login.unsupported'), text: [t('conn.incompatible.text', params)], retry: retryCheck },
      },
      checkFailed: {
        dot: 'warning',
        title: t('conn.failed.title', params),
        banner: {
          icon: 'alert',
          title: t('conn.failed.bannerTitle', params),
          text: [t(state.agentState.reason === 'backendMismatch' ? 'conn.backendMismatch' : 'conn.failed.text', params)],
          retry: retryCheck,
        },
      },
      error: {
        dot: 'offline',
        title: t('conn.error.title', params),
        banner: { icon: 'alert', title: t('conn.error.bannerTitle', params), text: [t('conn.error.text')], retry: retryCheck },
      },
    };
  }

  function createInlineCopyButton(value, doc = document) {
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = 'btn btn-secondary btn-sm inline-copy-btn';
    button.textContent = t('diag.copy');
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
        button.textContent = t('diag.copy');
      }, 1500);
    };
    return button;
  }

  function renderBannerText(target, parts) {
    const nodes = [];
    for (const part of parts) {
      if (typeof part === 'string') {
        nodes.push(document.createTextNode(part));
        continue;
      }
      const code = document.createElement('code');
      code.textContent = part.code;
      nodes.push(code);
      if (part.copy && part.code) {
        nodes.push(document.createTextNode(' '));
        nodes.push(createInlineCopyButton(part.code));
      }
    }
    target.replaceChildren(...nodes);
  }

  function setConnectionState(connState) {
    state.currentConnectionState = connState;
    const states = connectionStates();
    const config = states[connState] || states.error;
    dom.globalStatusDot.className = `status-dot ${config.dot}`;
    dom.globalStatusDot.title = config.title;
    dom.globalStatusDot.setAttribute('aria-label', config.title);
    callbacks.renderSubmitControls();
    if (connState === 'token' && dom.advancedConnection) dom.advancedConnection.open = true;

    const banner = config.banner;
    if (!banner) {
      dom.connectionBanner.classList.add('hidden');
      return;
    }
    dom.connectionBannerIcon.innerHTML = icon(banner.icon, 16);
    dom.connectionBannerTitle.textContent = banner.title;
    renderBannerText(dom.connectionBannerText, banner.text);
    dom.connectionBannerMeta.textContent = `${bridgeClient.host}:${bridgeClient.port}`;
    const retryLabel = document.createElement('span');
    retryLabel.textContent = banner.retry;
    dom.btnBannerRetry.innerHTML = icon('refresh', 14);
    dom.btnBannerRetry.append(retryLabel);
    dom.connectionBanner.classList.remove('hidden');
  }

  function setBridgeIndicator(connected) {
    dom.bridgeDot.className = `status-dot ${connected ? 'online' : 'offline'}`;
    dom.bridgeAddrText.textContent = `ws://${bridgeClient.host}:${bridgeClient.port}`;
  }

  function setAgyBadge(text, tone) {
    state.agyBadgeKey = AGY_BADGE_KEYS.find((key) => t(key) === text) || null;
    state.agyBadgeTone = tone || '';
    dom.agyDot.className = tone ? `status-dot ${tone}` : 'status-dot';
    dom.agyDrawerBadge.textContent = text;
  }

  function isCurrentBridgeSettings(stored) {
    return (Number(stored.bridgePort) || 8765) === bridgeClient.port
      && (stored.bridgeToken || '') === bridgeClient.token;
  }

  function applyBridgeSettings(settings, reconnect = false) {
    if (Object.hasOwn(settings, 'bridgePort')) {
      bridgeSettings.bridgePort = Number(settings.bridgePort) || 8765;
      if (dom.drawerPortInput) dom.drawerPortInput.value = bridgeSettings.bridgePort;
      callbacks.setDrawerPortError(false);
    }
    if (Object.hasOwn(settings, 'bridgeToken')) {
      bridgeSettings.bridgeToken = settings.bridgeToken || '';
      dom.drawerTokenInput.value = bridgeSettings.bridgeToken;
    }
    state.bridgeReconnectDeferred ||= reconnect;
    if (state.currentAgentLoop) {
      state.bridgeSettingsDeferred = true;
      return;
    }
    state.bridgeSettingsDeferred = false;
    const revision = bridgeClient.endpointRevision;
    bridgeClient.setPort(bridgeSettings.bridgePort);
    bridgeClient.setToken(bridgeSettings.bridgeToken);
    dom.bridgeAddrText.textContent = `ws://${bridgeClient.host}:${bridgeClient.port}`;
    const reconnectNow = state.bridgeReconnectDeferred || revision !== bridgeClient.endpointRevision;
    if (state.bridgeReconnectDeferred && revision === bridgeClient.endpointRevision) bridgeClient.resetSocket();
    state.bridgeReconnectDeferred = false;
    if (reconnectNow) {
      state.preparedStandby = false;
      if (bridgeClient.onStatusChange) void connectBridge();
    }
  }

  async function saveBridgeSetting(key, value) {
    const revision = bridgeClient.endpointRevision;
    await chrome.storage.local.set({ [key]: value });
    applyBridgeSettings({ [key]: value }, revision === bridgeClient.endpointRevision);
  }

  function resetAutoReconnect() {
    state.reconnectDelayMs = 5000;
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
  }

  function scheduleAutoReconnect() {
    if (state.reconnectTimer) return;
    state.reconnectTimer = setTimeout(async () => {
      state.reconnectTimer = null;
      if (bridgeClient.isConnected) {
        resetAutoReconnect();
        return;
      }
      try {
        await connectBridge(true);
      } catch {}

      if (!bridgeClient.isConnected) {
        state.reconnectDelayMs = Math.min(state.reconnectDelayMs * 2, 30000);
        scheduleAutoReconnect();
      } else {
        resetAutoReconnect();
      }
    }, state.reconnectDelayMs);
  }

  function connectBridge(silent = false) {
    const attempt = connectBridgeOnce(silent);
    return silent ? attempt : trackAgentCheck(attempt);
  }

  async function connectBridgeOnce(silent, { forceStatus = false } = {}) {
    let revision = bridgeClient.endpointRevision;
    if (!silent && !bridgeClient.isConnected) {
      setConnectionState('connecting');
    }

    const openSocket = async () => {
      const connection = bridgeClient.connect();
      const socket = bridgeClient.ws;
      if (forceStatus && socket && !bridgeClient.isConnected) {
        bridgeOpenChecks.set(socket, { force: true });
      }
      const isCurrent = () => revision === bridgeClient.endpointRevision
        && socket === bridgeClient.ws && bridgeClient.isConnected;
      await connection;
      if (!isCurrent()) return false;
      resetAutoReconnect();
      await bridgeOpenChecks.get(socket)?.result;
      return isCurrent();
    };

    if (bridgeClient.token) {
      try {
        return await openSocket();
      } catch {
        if (revision !== bridgeClient.endpointRevision) return false;
      }
    }

    let tokenMismatch = false;
    const previousInput = dom.drawerTokenInput.value;
    const fetched = await (callbacks.readBridgeTokenFile || readBridgeTokenFile)();
    if (revision !== bridgeClient.endpointRevision) return false;
    if (typeof fetched === 'string' && fetched !== bridgeClient.token) {
      bridgeClient.setToken(fetched);
      bridgeSettings.bridgeToken = fetched;
      revision = bridgeClient.endpointRevision;
      if (dom.drawerTokenInput.value === previousInput) dom.drawerTokenInput.value = fetched;
      await chrome.storage.local.set({ bridgeToken: fetched });
      if (revision !== bridgeClient.endpointRevision) return false;
      try {
        return await openSocket();
      } catch {
        if (revision !== bridgeClient.endpointRevision) return false;
        tokenMismatch = true;
      }
    } else if (fetched?.denied || (typeof fetched === 'string' && fetched === bridgeClient.token)) {
      tokenMismatch = true;
    }

    if (!silent) {
      setBridgeIndicator(false);
      if (tokenMismatch) {
        setAgyBadge(t('conn.token.title'), 'offline');
        setConnectionState('token');
      } else {
        setAgyBadge(t('agy.badge.offline'));
        setConnectionState('offline');
      }
      scheduleAutoReconnect();
    }
    return false;
  }

  function handleBridgeStatus(connected, endpointChanged = false) {
    if (!connected) {
      statusVerifier.reset();
      setAgentStatus();
      setBridgeIndicator(false);
      dom.diagResult.classList.add('hidden');
      if (endpointChanged) {
        resetAutoReconnect();
        setAgyBadge(t('settings.checking'));
        setConnectionState('connecting');
        return;
      }
      setAgyBadge(t('agy.badge.offline'));
      setConnectionState('offline');
      scheduleAutoReconnect();
    } else {
      resetAutoReconnect();
      setBridgeIndicator(true);
      callbacks.announcePanel();
      const socket = bridgeClient.ws;
      const force = bridgeOpenChecks.get(socket)?.force ?? false;
      bridgeOpenChecks.set(socket, { force, result: verifyAgentStatus({ force }) });
    }
  }

  const statusVerifier = createStatusVerifier({
    bridgeClient,
    onStateChange: (nextState) => {
      setConnectionState(nextState);
      if (nextState === 'ready' && dom.promptInput.value.trim()) maybePrepareSession();
    },
    onBadgeChange: (text, tone) => setAgyBadge(text, tone),
    onStatus: setAgentStatus,
  });

  function setAgentStatus(status = { installed: false, loggedIn: false }) {
    if (state.agentState.backend !== status.backend || !status.loggedIn) state.preparedStandby = false;
    state.agentState = status;
    dom.drawerCliLabel.textContent = `${agentCliName(callbacks.effectiveAgentBackend())} CLI`;
    callbacks.renderGrokAvailability();
    callbacks.renderAgentModels();
    callbacks.renderAgentSettingAvailability();
    callbacks.renderModelScreenAvailability();
  }

  function applyAgentBackendPreference(value) {
    const next = normalizeAgentBackend(value);
    dom.drawerBackendSelect.value = next;
    if (next === state.agentBackendPreference) return;
    state.agentBackendPreference = next;
    statusVerifier.reset();
    state.preparedStandby = false;
    setAgentStatus();
    dom.diagResult.classList.add('hidden');
    if (bridgeClient.isConnected) {
      setAgyBadge(t('settings.checking'));
      setConnectionState('connecting');
      verifyAgentStatus();
    }
  }

  function trackAgentCheck(promise) {
    const tracked = promise.finally(() => {
      if (state.agentCheckPending === tracked) state.agentCheckPending = null;
    });
    state.agentCheckPending = tracked;
    return tracked;
  }

  function verifyAgentStatus(options) {
    return trackAgentCheck(statusVerifier.verify({ ...options, backend: state.agentBackendPreference || undefined }));
  }

  async function retryConnection() {
    if (bridgeClient.isConnected) {
      await verifyAgentStatus({ force: true });
    } else {
      await connectBridge();
    }
  }

  async function runDiagnostics(force) {
    if (state.diagnosticsRunning) return;
    state.diagnosticsRunning = true;
    dom.btnRunDiagnostics.disabled = true;
    dom.btnRunDiagnosticsForce.disabled = true;
    try {
      const { interactiveMaxTokens } = await chrome.storage.local.get('interactiveMaxTokens');
      const preference = state.agentBackendPreference;
      let revision = bridgeClient.endpointRevision;
      let socket = bridgeClient.ws;
      let openingCheck;
      const result = await runConnectionDiagnostics({
        bridgeClient,
        connect: async () => {
          const connected = await connectBridgeOnce(true, { forceStatus: force });
          if (connected && bridgeClient.isConnected) {
            revision = bridgeClient.endpointRevision;
            socket = bridgeClient.ws;
            openingCheck = bridgeOpenChecks.get(socket);
            return true;
          }
          return false;
        },
        fetchBridgeToken: callbacks.readBridgeTokenFile || readBridgeTokenFile,
        extensionId: chrome.runtime.id,
        checkStatus: (options) => {
          if (socket !== bridgeClient.ws || !bridgeClient.isConnected) return;
          const check = openingCheck;
          openingCheck = null;
          return check && (!options.force || check.force) ? check.result : verifyAgentStatus(options);
        },
        backend: callbacks.effectiveAgentBackend(),
        historyStore: runHistoryStore,
        tokenBudget: positiveTokenBudget(interactiveMaxTokens),
        force,
      });
      if (preference !== state.agentBackendPreference || revision !== bridgeClient.endpointRevision) return;
      if (result.connected && (socket !== bridgeClient.ws || !bridgeClient.isConnected)) return;
      state.diagnostics = result;
      renderDiagnosticRows(dom.diagTableBody, state.diagnostics.rows());
      dom.diagResult.classList.remove('hidden');
    } finally {
      state.diagnosticsRunning = false;
      dom.btnRunDiagnostics.disabled = false;
      dom.btnRunDiagnosticsForce.disabled = false;
    }
  }

  return {
    bridgeSettings,
    statusVerifier,
    maybePrepareSession,
    connectionStates,
    renderBannerText,
    setConnectionState,
    setBridgeIndicator,
    setAgyBadge,
    isCurrentBridgeSettings,
    applyBridgeSettings,
    saveBridgeSetting,
    resetAutoReconnect,
    scheduleAutoReconnect,
    connectBridge,
    connectBridgeOnce,
    handleBridgeStatus,
    setAgentStatus,
    applyAgentBackendPreference,
    trackAgentCheck,
    verifyAgentStatus,
    retryConnection,
    runDiagnostics,
  };
}
