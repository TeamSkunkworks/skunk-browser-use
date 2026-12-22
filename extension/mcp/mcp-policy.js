import { LOCAL_ACTIONS } from '../shared/exec-scope.js';
import { t } from '../shared/i18n.js';

const TAB_ACTIONS = new Set(['navigate', 'new_tab', 'switch_tab', 'close_tab', 'history']);
const DENIED_ACTIONS = new Set([...LOCAL_ACTIONS, 'local_action', 'upload', 'save_pdf', 'save_download', 'screenshot', 'capture_screenshot', 'javascript', 'list_tools', 'call_tool']);

export const MCP_GOAL_ERRORS = Object.freeze({
  mcp_invalid_action: 'MCP goal action is invalid',
  mcp_action_not_allowed: 'MCP goals do not allow local, file, screenshot, javascript, or site tool actions',
  mcp_current_tab_only: 'MCP goal is restricted to the current tab',
  mcp_host_not_allowed: 'MCP goal destination is unknown or outside allowedHosts',
});

function allowedHostsError(key) {
  return Object.assign(new Error(t(key)), { i18nKey: key });
}

export function normalizeMcpAllowedHosts(value = []) {
  if (!Array.isArray(value)) throw allowedHostsError('mcp.error.allowedHosts.notArray');
  return [...new Set(value.map((host) => {
    if (typeof host !== 'string' || !host || /[\s/\\?#@*%]/u.test(host)) throw allowedHostsError('mcp.error.allowedHosts.exactOnly');
    let url;
    try { url = new URL(`https://${host}`); } catch { throw allowedHostsError('mcp.error.allowedHosts.invalidHost'); }
    if (!url.hostname || url.port || url.host !== url.hostname || (host.includes(':') && !/^\[[0-9a-f:.]+\]$/i.test(host))) {
      throw allowedHostsError('mcp.error.allowedHosts.noPortOrUrl');
    }
    if (/^\d+\.\d+\.\d+\.\d+$/.test(url.hostname) && host !== url.hostname) {
      throw allowedHostsError('mcp.error.allowedHosts.exactIpOnly');
    }
    if (!url.hostname.startsWith('[')) {
      const hostname = url.hostname;
      if (hostname.length > 253 || !hostname.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) {
        throw allowedHostsError('mcp.error.allowedHosts.invalidHost');
      }
    }
    return url.hostname.toLowerCase();
  }))];
}

export function mcpGoalHostAllowed(value, allowedHosts) {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:')
      && !url.username && !url.password && allowedHosts.includes(url.hostname);
  } catch {
    return false;
  }
}

export function mcpGoalActionTypeError(type, allowedHosts) {
  if (DENIED_ACTIONS.has(type)) return 'mcp_action_not_allowed';
  return !allowedHosts.length && TAB_ACTIONS.has(type) ? 'mcp_current_tab_only' : '';
}

export function mcpGoalActionError(action, { allowedHosts, currentUrl }) {
  if (!action || typeof action !== 'object') return 'mcp_invalid_action';
  if (Array.isArray(action)) {
    for (const sub of action) {
      const reason = mcpGoalActionError(sub, { allowedHosts, currentUrl });
      if (reason) return reason;
    }
    return '';
  }
  if (typeof action.action !== 'string') return 'mcp_invalid_action';
  const type = action.action.toLowerCase();
  const typeError = mcpGoalActionTypeError(type, allowedHosts);
  if (typeError) return typeError;
  if (type === 'batch') {
    if (!Array.isArray(action.actions)) return 'mcp_invalid_action';
    for (const sub of action.actions) {
      const reason = mcpGoalActionError(sub, { allowedHosts, currentUrl });
      if (reason) return reason;
    }
  }
  if ((type === 'navigate' || type === 'new_tab') && !mcpGoalHostAllowed(action.url, allowedHosts)) return 'mcp_host_not_allowed';
  if (type === 'history' && (String(action.go || '').toLowerCase() !== 'reload'
    || (currentUrl !== undefined && !mcpGoalHostAllowed(currentUrl, allowedHosts)))) return 'mcp_host_not_allowed';
  return '';
}
export function mcpGoalSourceAllowed(source, allowedHosts) {
  const value = typeof source === 'string'
    ? source
    : source?.sourceOrigin || source?.origin || source?.sourceUrl || source?.url;
  return mcpGoalHostAllowed(value, allowedHosts);
}
