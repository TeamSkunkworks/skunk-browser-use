import { childTarget, isFrameTargetType, logIgnored } from './cdp-session-manager.js';
import { CANCEL_MCP_MOUSE_ACTIVATION, STOP_MCP_ACTIVATION_GUARD, buildMcpActivationGuard } from '../page-scripts/mcp-activation.js';
import { flattenFrameTree } from './cdp-frame-geometry.js';

export function enableMcpNavigation(controller, policy, { tabId, sessionId }) {
  const key = `${tabId}:${sessionId || ''}`;
  if (!policy.owners.has(key)) {
    const owner = sessionId ? { tabId, sessionId } : { tabId };
    const enabling = controller.sendCommand(owner, 'Fetch.enable', {
      patterns: [{ resourceType: 'Document' }],
    }, controller.commandTimeoutMs, { allowDuringDialog: true }).catch((error) => {
      if (policy.owners.get(key) === enabling) policy.owners.delete(key);
      throw error;
    });
    policy.owners.set(key, enabling);
  }
  return policy.owners.get(key);
}

export async function withMcpActivationPolicy(controller, tabId, hosts, work) {
  if (controller.session?.tabId !== tabId || !controller._boundEvent) return { ok: false, reason: 'mcp_host_not_allowed' };
  const session = controller.session;
  const { target } = session;
  const policy = controller.session.mcpNavigation ??= { hosts, owners: new Map(), blocked: 0, pendingBlockedPopups: 0 };
  policy.hosts = hosts;
  const startBlocked = policy.blocked;
  const owners = [target];
  for (const frame of controller.childSessions.values()) {
    if (isFrameTargetType(frame.type)) owners.push(childTarget(target, frame.sessionId));
  }
  for (const popupTabId of controller.popupTabs || []) {
    owners.push({ tabId: popupTabId });
  }
  const scopes = [];
  const guard = buildMcpActivationGuard(hosts);
  let result;
  let blocked = false;
  try {
    try {
      await Promise.all(owners.map((owner) => controller.enableMcpNavigation(policy, owner)));
      for (const owner of owners) {
        const frames = flattenFrameTree((await controller.sendCommand(owner, 'Page.getFrameTree'))?.frameTree);
        if (!frames.length) return { ok: false, reason: 'mcp_host_not_allowed' };
        for (const { id } of frames) {
          const scope = await controller.scopeFor(owner, { frameId: id, allowMainWorld: false });
          scopes.push(scope);
          if (await controller.evaluate(owner, guard, { contextId: scope.contextId }) !== true) {
            return { ok: false, reason: 'mcp_host_not_allowed' };
          }
        }
      }
    } catch (error) {
      const dialog = controller.dialogOutcome(error);
      if (dialog) return dialog;
      if (error?.isAborted || error?.isDeadlineExceeded) throw error;
      return { ok: false, reason: 'mcp_host_not_allowed' };
    }
    session.mcpActivationScopes = scopes;
    result = await work();
  } finally {
    delete session.mcpActivationScopes;
    policy.pendingBlockedPopups = 0;
    await Promise.all(scopes.map(async ({ target: scopeTarget, contextId }) => {
      const response = await controller.sendCommand(scopeTarget, 'Runtime.evaluate', {
        expression: STOP_MCP_ACTIVATION_GUARD, contextId, returnByValue: true,
      }, Math.min(controller.commandTimeoutMs, 1000), { allowDuringDialog: true }).catch(logIgnored);
      if (response?.result?.value === true) blocked = true;
    }));
  }
  return blocked || policy.blocked !== startBlocked ? { ok: false, reason: 'mcp_host_not_allowed' } : result;
}

export async function releaseBlockedMcpClick(controller, target, params) {
  const scopes = controller.session?.mcpActivationScopes;
  if (!scopes?.length) return;
  const armed = await Promise.all(scopes.map(({ target: owner, contextId }) =>
    controller.evaluate(owner, CANCEL_MCP_MOUSE_ACTIVATION, { contextId })));
  if (!armed.every((value) => value === true)) return;
  await controller.sendCommand(target, 'Input.dispatchMouseEvent', {
    ...params, type: 'mouseReleased', buttons: 0,
  });
}
