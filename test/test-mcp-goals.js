import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { AgentLoop } from '../extension/agent/loop/agent-loop.js';
import { CdpController } from '../extension/agent/cdp/cdp-controller.js';
import { actionSchemaFor, buildObservation, buildSessionPreamble, extractAndValidateAction } from '../bridge/backends/agy-client.js';
import { mcpGoalActionError, normalizeMcpAllowedHosts } from '../extension/mcp/mcp-policy.js';
import { createMcpRunController, handleMcpPanelRequest } from '../extension/mcp/mcp-panel.js';
import { buildMcpActivationGuard } from '../extension/agent/page-scripts/mcp-activation.js';

function harness(t, { getStorage = async () => ({}) } = {}) {
  const previous = globalThis.chrome;
  const tabs = new Map([
    [1, { id: 1, windowId: 1, active: true, url: 'https://example.com/start', title: 'Target' }],
    [2, { id: 2, windowId: 1, active: false, url: 'https://example.com/private', title: 'Unrelated private tab' }],
  ]);
  const frameSources = new Map();
  const currentTargets = new Map();
  const pointTargets = new Map();
  const calls = { snapshots: [], clicks: [], updates: [], removed: [], modelShots: 0, panelShots: 0, local: 0 };
  const getTab = async (id) => {
    if (!tabs.has(id)) throw new Error(`No tab with id: ${id}`);
    return { ...tabs.get(id) };
  };
  globalThis.chrome = {
    storage: { local: { get: getStorage } },
    tabs: {
      get: getTab,
      query: async () => [...tabs.values()].map((tab) => ({ ...tab })),
      update: async (id, changes) => {
        calls.updates.push({ id, ...changes });
        const tab = { ...await getTab(id), ...changes };
        tabs.set(id, tab);
        return tab;
      },
      create: async (properties) => {
        const tab = { id: Math.max(...tabs.keys()) + 1, windowId: 1, ...properties };
        tabs.set(tab.id, tab);
        return tab;
      },
      remove: async (id) => { calls.removed.push(id); tabs.delete(id); },
      goBack: async () => { throw new Error('History must not run'); },
    },
  };
  t.after(() => { globalThis.chrome = previous; });
  const cdp = {
    async withMcpActivationPolicy(_id, _hosts, work) { return work(); },
    async readMainDocument(id) {
      const { url } = await getTab(id);
      return { id: `${id}:${url}`, url };
    },
    async takeSnapshot(id) {
      const { url } = await getTab(id);
      calls.snapshots.push(id);
      return {
        url, title: 'Target', visibleText: 'Page text',
        documentSources: [{ url, origin: new URL(url).origin }],
        documentSourcesComplete: true,
        interactiveElements: [{
          ref: 1, tag: 'button', text: 'Continue', sourceOrigin: 'https://example.com',
        }],
      };
    },
    async frameDocumentSource(_id, { frameId, sessionId }) {
      return frameSources.get(sessionId || frameId) || null;
    },
    async inspectRefDestination(id, { ref, frameId, sessionId }) {
      return currentTargets.get(String(ref)) || {
        ref,
        sourceOrigin: frameSources.get(sessionId || frameId)?.origin || new URL(tabs.get(id).url).origin,
      };
    },
    async inspectPoint(_id, { x, y }) {
      return pointTargets.get(`${x},${y}`) || null;
    },
    async click(id) { calls.clicks.push(id); return { ok: true }; },
    async captureModelShot() { calls.modelShots++; return 'image'; },
    async capturePanelShot() { calls.panelShots++; return 'image'; },
  };
  const queries = [];
  const queue = [];
  const bridge = {
    async queryAction(params) {
      queries.push(params);
      return { success: true, action: queue.shift() || { action: 'done', message: 'Completed' }, usage: { totalTokens: 1 } };
    },
    async runLocalAction() { calls.local++; return { success: true }; },
    endRun() {},
  };
  const loop = new AgentLoop({ cdpController: cdp, maxSteps: 5 });
  return {
    tabs, calls, cdp, bridge, queries, queue, loop, frameSources, pointTargets, currentTargets,
    run: (options = {}) => loop.start({ goal: 'Read the page', targetTabId: 1, bridgeClient: bridge, mcpGoal: true, scope: 'full', vision: true, screenToModel: true, runId: 'reserved-goal', ...options }),
  };
}

test('MCP activation retries a transient Fetch.enable failure', async () => {
  const controller = new CdpController();
  controller.session = { tabId: 1, target: { tabId: 1 } };
  controller._boundEvent = () => {};
  let enableAttempts = 0;
  controller.sendCommand = async (_target, method, params) => {
    switch (method) {
      case 'Fetch.enable':
        if (++enableAttempts === 1) throw new Error('temporary failure');
        return {};
      case 'Page.getFrameTree':
        return { frameTree: { frame: { id: 'main' } } };
      case 'Page.createIsolatedWorld':
        return { executionContextId: 1 };
      case 'Runtime.evaluate':
        return { result: { value: params.expression.includes('example.com') } };
      default:
        assert.fail(`Unexpected CDP command: ${method}`);
    }
  };
  const run = (work) => controller.withMcpActivationPolicy(1, ['example.com'], work);
  assert.deepEqual(await run(() => assert.fail('MCP action ran without Fetch enabled')), {
    ok: false, reason: 'mcp_host_not_allowed',
  });
  const result = { ok: true, detail: 'clicked' };
  assert.equal(await run(() => result), result);
  assert.equal(await run(() => result), result);
  assert.equal(enableAttempts, 2);
});

test('MCP discards newly created tabs outside the goal scope', async (t) => {
  const { loop, tabs, calls } = harness(t);
  loop.mcpGoal = true;
  loop.tabs.reset(1);
  for (const [hosts, reason] of [
    [[], 'mcp_tab_not_allowed'],
    [['example.com'], 'mcp_host_not_allowed'],
  ]) {
    loop.mcpAllowedHosts = hosts;
    const before = calls.removed.length;
    assert.deepEqual(await loop.tabs.openTab(1, 'https://outside.test/'), { ok: false, reason });
    assert.deepEqual(calls.removed.slice(before), [3]);
    assert.deepEqual([...tabs.keys()], [1, 2]);
    assert.equal(loop.tabs.targetTabId, 1);
  }
});

function dialogFixture(t, allowedHosts = []) {
  const { loop } = harness(t);
  const cdp = new CdpController();
  const answers = [];
  let emit;
  globalThis.chrome.runtime = { lastError: null };
  globalThis.chrome.debugger = {
    attach: async () => {},
    detach: async () => {},
    onEvent: {
      addListener(listener) { emit = listener; },
      removeListener() {},
    },
    sendCommand(target, method, params, callback) {
      if (method === 'Page.handleJavaScriptDialog') answers.push({ target, params });
      callback({});
    },
  };
  Object.assign(loop, { cdpController: cdp, mcpGoal: true, mcpAllowedHosts: allowedHosts });
  loop.tabs.reset(1);
  return {
    loop, cdp, answers,
    open(target, url, message) {
      emit(target, 'Page.javascriptDialogOpening', { type: 'prompt', url, message });
    },
    async query() {
      const snapshot = await loop.observePage();
      return loop.buildActionQuery(snapshot, {}, '', {});
    },
  };
}

test('current-tab MCP goals can observe and answer a dialog on the starting tab', async (t) => {
  const fixture = dialogFixture(t);
  await fixture.loop.ensureDebugger(1);
  fixture.open({ tabId: 1 }, 'https://example.com/start', 'Starting tab prompt');

  const query = await fixture.query();
  assert.equal(query.dialogMessage, 'Starting tab prompt');
  assert.equal(query.dialogType, 'prompt');
  assert.equal((await fixture.loop.dispatchAction({ action: 'dialog', accept: true, text: 'answer' })).ok, true);
  assert.deepEqual(fixture.answers, [{ target: { tabId: 1 }, params: { accept: true, promptText: 'answer' } }]);
});

test('current-tab MCP goals hide and cannot answer a popup dialog even on the same host', async (t) => {
  const fixture = dialogFixture(t);
  await fixture.loop.ensureDebugger(1);
  const popupUrl = 'https://example.com/popup-private';
  fixture.open({ tabId: 1 }, 'https://example.com/start', 'Starting tab prompt');
  assert.equal((await fixture.query()).dialogMessage, 'Starting tab prompt');
  fixture.cdp.popupTabs.add(2);
  fixture.open({ tabId: 2 }, popupUrl, 'Private popup prompt');

  const denied = { ok: false, reason: 'mcp_tab_not_allowed' };
  assert.deepEqual(await fixture.loop.dispatchAction({ action: 'dialog', accept: false }), denied);
  const query = await fixture.query();
  assert.match(query.snapshotText, /outside the MCP target scope/);
  assert.equal(query.dialogMessage, '');
  assert.doesNotMatch(JSON.stringify(query), /Private popup prompt|popup-private/);
  assert.deepEqual(await fixture.cdp.withSession(1, (target) => fixture.cdp.sendCommand(target, 'Runtime.evaluate')), denied);
  assert.deepEqual(fixture.answers, []);
});

test('MCP host limits use the dialog source, not the allowed top-level tab URL', async (t) => {
  const fixture = dialogFixture(t, ['example.com']);
  await fixture.loop.ensureDebugger(1);

  for (const url of ['https://other.example/frame-private', undefined]) {
    fixture.open({ tabId: 1, sessionId: 'child-frame' }, url, 'Private frame prompt');
    const query = await fixture.query();
    assert.match(query.snapshotText, /mcp_host_not_allowed/);
    assert.doesNotMatch(JSON.stringify(query), /Private frame prompt|frame-private/);
    assert.deepEqual(await fixture.loop.dispatchAction({ action: 'dialog', accept: false }), {
      ok: false, reason: 'mcp_host_not_allowed',
    });
  }
  assert.deepEqual(fixture.answers, []);
});

test('goal arguments reject unsafe limits and hosts before submitting', async () => {
  let submissions = 0;
  const deps = { submitGoal: async (args) => { submissions++; return { ok: true, result: args }; } };
  for (const args of [
    { goal: '' }, { goal: 'x'.repeat(501) }, { goal: 'Read', maxSteps: 0 },
    { goal: 'Read', maxTokens: Number.MAX_SAFE_INTEGER + 1 }, { goal: 'Read', maxSteps: 1.5 },
    { goal: 'Read', allowedHosts: ['https://example.com'] }, { goal: 'Read', allowedHosts: ['*.example.com'] },
    { goal: 'Read', allowedHosts: ['example.com:443'] }, { goal: 'Read', allowedHosts: ['user@example.com'] },
    { goal: 'Read', allowedHosts: ['example.com/path'] }, { goal: 'Read', allowedHosts: ['127.1'] },
  ]) {
    const outcome = await handleMcpPanelRequest({ tool: 'run_goal', args }, deps);
    assert.equal(outcome.ok, false, JSON.stringify(args));
  }
  assert.equal(submissions, 0);
  const accepted = await handleMcpPanelRequest({ tool: 'run_goal', args: { goal: ' Read ', maxSteps: 2, maxTokens: 100, allowedHosts: ['EXAMPLE.com', 'example.com'] } }, deps);
  assert.deepEqual(accepted.result, { goal: 'Read', maxSteps: 2, maxTokens: 100, allowedHosts: ['example.com'] });
  assert.equal((await handleMcpPanelRequest({ tool: 'run_goal', args: { goal: 'Read', resultSchema: { fields: {} } } }, deps)).ok, false);
  const withSchema = await handleMcpPanelRequest({
    tool: 'run_goal',
    args: { goal: 'Read', resultSchema: { fields: { title: { type: 'string', required: true } } } },
  }, deps);
  assert.deepEqual(withSchema.result.resultSchema, { fields: { title: { type: 'string', required: true } } });
  assert.deepEqual(normalizeMcpAllowedHosts(undefined), []);
});

test('status and stale cancellation do not acquire a lock or invoke data dependencies', async () => {
  const manual = { isRunning: true, runId: 'manual', currentStep: 7, safeStatus: 'running', runStartedAt: 123, stop() { assert.fail('Manual run stopped'); } };
  const runs = createMcpRunController();
  const deps = {
    getRunStatus: () => runs.getStatus(manual),
    cancelRun: (id) => runs.cancel(id),
    tryLock() { assert.fail('Control request acquired a lock'); },
    getShortcuts() { assert.fail('Control request loaded shortcuts'); },
  };
  const status = await handleMcpPanelRequest({ tool: 'get_run_status' }, deps);
  assert.deepEqual(status, { ok: true, result: { running: true, runId: 'manual', step: 7, statusText: 'running', startedAt: 123 } });
  assert.deepEqual(await handleMcpPanelRequest({ tool: 'cancel_run' }, deps), { ok: true, result: { status: 'not_running' } });
  assert.equal((await handleMcpPanelRequest({ tool: 'cancel_run', args: { runId: '' } }, deps)).ok, false);
});

test('pending MCP reservation cancels without binding or stopping an unrelated loop', () => {
  const progress = [];
  const runs = createMcpRunController({ onProgress: (id, status) => progress.push({ id, status }) });
  const run = runs.reserve('request-1');
  assert.equal(runs.reserve('busy'), null);
  assert.equal(progress[0].status.statusText, 'starting');
  assert.ok(progress[0].status.startedAt > 0);
  assert.deepEqual(runs.cancel('stale'), { status: 'not_running' });
  assert.equal(runs.getStatus().running, true);
  assert.equal(runs.cancel(run.runId).status, 'stopped');
  assert.equal(runs.bind(run, { stop() { assert.fail('Cancelled reservation was bound'); } }), false);
  assert.deepEqual(runs.cancel(), { status: 'not_running' });
  runs.complete(run, true);
  assert.equal(runs.getStatus().statusText, 'stopped');
  runs.release(run);
  assert.deepEqual(runs.getStatus(), { running: false, runId: null, step: 0, statusText: 'idle', startedAt: null });
});

test('matching cancellation stops only its loop and ignores stale cleanup and untrusted status text', () => {
  let stops = 0;
  const progress = [];
  const runs = createMcpRunController({ onProgress: (id, status) => progress.push({ id, status }) });
  const first = runs.reserve('first-request');
  assert.equal(runs.bind(first, { currentStep: 3, stop() { stops++; } }), true);
  runs.progress(first, 'Page secret query=token', 3);
  assert.equal(runs.getStatus().statusText, 'starting');
  assert.equal(runs.cancel(first.runId).status, 'stopped');
  assert.equal(stops, 1);
  runs.release(first);
  const second = runs.reserve('second-request');
  runs.complete(first, true);
  runs.release(first);
  assert.equal(runs.getStatus().runId, second.runId);
  assert.equal(runs.getStatus().running, true);
  assert.equal(JSON.stringify(progress).includes('Page secret'), false);
  assert.deepEqual(Object.keys(runs.getStatus()), ['running', 'runId', 'step', 'statusText', 'startedAt']);
});

test('timeout cancellation matches the original request even across subsequent runs', () => {
  let stops = 0;
  const runs = createMcpRunController();
  const first = runs.reserve('first');
  assert.equal(runs.cancelRequest('wrong').status, 'not_running');
  assert.equal(runs.cancelRequest('first').status, 'stopped');
  assert.equal(runs.bind(first, { stop() { assert.fail('cancelled request started'); } }), false);
  runs.release(first);
  const second = runs.reserve('second');
  runs.bind(second, { isRunning: true, stop() { stops++; } });
  assert.equal(runs.cancelRequest('first').status, 'not_running');
  assert.equal(runs.getStatus().running, true);
  assert.equal(stops, 0);
  assert.equal(runs.cancelRequest('second').status, 'stopped');
  assert.equal(stops, 1);
});

test('goal runs retain reserved identity and never capture either panel or model screenshots', async (t) => {
  const h = harness(t);
  h.queue.push({ action: 'click', ref: 1 }, { action: 'done', message: 'Read' });
  const result = await h.run({ allowedHosts: ['EXAMPLE.com'], maxSteps: 2, maxTokens: 20 });
  assert.equal(result.success, true);
  assert.equal(h.loop.runId, 'reserved-goal');
  assert.equal(h.loop.maxSteps, 2);
  assert.equal(h.loop.maxTokens, 20);
  assert.equal(h.calls.modelShots, 0);
  assert.equal(h.calls.panelShots, 0);
  assert.equal(h.queries.length, 2);
  for (const query of h.queries) {
    assert.equal(query.scope, 'browser');
    assert.equal(query.mcp, true);
    assert.equal(query.mcpGoal, true);
    assert.equal(query.screenToModel, false);
    assert.equal(query.screenshot, undefined);
    assert.deepEqual(query.allowedHosts, ['example.com']);
  }
});

test('a page tool reaches the interactive model but not the MCP goal model', async (t) => {
  const h = harness(t);
  const discovery = [];
  const takeSnapshot = h.cdp.takeSnapshot;
  h.cdp.takeSnapshot = async (id, { discoverSiteTools }) => {
    discovery.push(discoverSiteTools);
    return { ...await takeSnapshot(id), siteTools: ['add_to_cart'] };
  };
  assert.equal((await h.run({ mcpGoal: false, vision: false, screenToModel: false })).success, true);
  assert.equal((await h.run()).success, true);
  assert.deepEqual(discovery, [true, false]);
  const [interactive, restricted] = h.queries;
  assert.match(buildObservation(interactive), /add_to_cart/);
  assert.match(buildObservation(interactive), /Prefer call_tool/);
  assert.equal(restricted.siteTools, undefined);
  assert.doesNotMatch(buildObservation({ ...interactive, mcpAllowedHosts: [] }), /add_to_cart|call_tool/);
});

test('MCP action guidance and schemas distinguish current-tab runs from allowlisted runs', () => {
  const denied = ['list_tools', 'call_tool', 'upload', 'javascript', 'save_pdf', 'save_download'];
  const tabChanges = ['navigate', 'switch_tab', 'new_tab', 'close_tab', 'history'];
  for (const mcpAllowedHosts of [[], ['example.com']]) {
    const { properties } = actionSchemaFor('browser', mcpAllowedHosts);
    const batch = properties.actions.items.properties.action.enum;
    const prompt = buildSessionPreamble({ goal: 'Read', scope: 'browser', mcpAllowedHosts });
    for (const action of denied) {
      assert.ok(!properties.action.enum.includes(action), action);
      assert.ok(!batch.includes(action), action);
      assert.doesNotMatch(prompt, new RegExp(`\\b${action}\\b`));
    }
    assert.ok(batch.includes('click'));
    for (const action of tabChanges) {
      assert.equal(properties.action.enum.includes(action), mcpAllowedHosts.length > 0, action);
      assert.equal(prompt.includes(`- ${action} {`), mcpAllowedHosts.length > 0, action);
    }
    if (mcpAllowedHosts.length) {
      assert.deepEqual(properties.go.enum, ['reload']);
      assert.match(prompt, /example\.com/);
      assert.doesNotMatch(prompt, /go is back|chrome:\/\//);
    } else {
      assert.equal(properties.go, undefined);
    }
  }
  assert.ok(actionSchemaFor('browser').properties.action.enum.includes('call_tool'));
  assert.ok(actionSchemaFor('browser').properties.actions.items.properties.action.enum.includes('upload'));
});

test('MCP schemas omit local writes and shell arguments even in full scope', () => {
  for (const hosts of [[], ['example.com']]) {
    const { properties } = actionSchemaFor('full', hosts);
    for (const fields of [properties, properties.actions.items.properties]) {
      for (const key of ['content', 'command', 'cwd']) assert.equal(fields[key], undefined, key);
    }
  }
  const { properties } = actionSchemaFor('full');
  for (const key of ['content', 'command', 'cwd']) assert.equal(properties[key].type, 'string', key);
});

test('MCP destination schema accepts HTTP(S) URLs only at exact allowlisted hosts', () => {
  const hosts = normalizeMcpAllowedHosts(['Example.com', '192.0.2.1', '[2001:db8::1]']);
  const schema = actionSchemaFor('browser', hosts);
  const { pattern } = schema.then.properties.url;
  assert.deepEqual(schema.if.properties.action.enum, ['navigate', 'new_tab']);
  assert.equal(schema.properties.url.pattern, undefined);
  assert.equal(schema.properties.actions.items.properties.url.pattern, undefined);
  for (const allowedHosts of [hosts, []]) {
    const wait = extractAndValidateAction({ action: 'wait', url: '/checkout' });
    assert.equal(wait.url, '/checkout');
    assert.equal(mcpGoalActionError(wait, { allowedHosts }), '');
  }
  for (const action of ['navigate', 'new_tab']) {
    assert.equal(mcpGoalActionError({ action, url: '/checkout' }, { allowedHosts: hosts }), 'mcp_host_not_allowed');
  }
  assert.equal(typeof pattern, 'string');
  const urlPattern = new RegExp(pattern);
  for (const url of [
    'https://example.com',
    'HTTP://EXAMPLE.COM:8080/path',
    'https://example.com?next=https://other.test',
    'https://192.0.2.1#section',
    'https://[2001:DB8::1]:8443/',
  ]) {
    assert.match(url, urlPattern);
  }
  for (const url of [
    'https://other.test/',
    'https://example.com.other.test/',
    'https://sub.example.com/',
    'https://exampleXcom/',
    'https://example.com@other.test/',
    'https://user@example.com/',
    'https://example.com:443@other.test/',
    'https://[2001:db8::2]/',
    'ftp://example.com/',
    '//example.com/',
  ]) {
    assert.doesNotMatch(url, urlPattern);
  }
  assert.equal(actionSchemaFor('browser').properties.url.pattern, undefined);
});

test('MCP allowed hosts do not bypass risky-action confirmation', async (t) => {
  const h = harness(t);
  h.cdp.takeSnapshot = async (id) => {
    h.calls.snapshots.push(id);
    const url = h.tabs.get(id).url;
    return {
      url, title: 'Target', visibleText: '',
      documentSources: [{ url, origin: new URL(url).origin }],
      documentSourcesComplete: true,
      interactiveElements: [{
        ref: 1, tag: 'button', text: '결제', sourceOrigin: 'https://example.com',
      }],
    };
  };
  const prompts = [];
  h.queue.push({ action: 'click', ref: 1 });
  const result = await h.run({
    allowedHosts: ['example.com'],
    confirmRiskyActions: true,
    onConfirmRisky: async (risk) => { prompts.push(risk.kind); return 'stop'; },
  });
  assert.equal(result.success, false);
  assert.deepEqual(prompts, ['risky_click']);
  assert.deepEqual(h.calls.clicks, []);
});

test('protected observation stops before querying the model when the document ID is missing', async (t) => {
  const h = harness(t);
  h.cdp.readMainDocument = async (id) => ({ url: h.tabs.get(id).url });

  await assert.rejects(h.run({ confirmRiskyActions: true }), /관찰할 문서를 확인하지 못했습니다/);
  assert.deepEqual(h.queries, []);
});

test('stop during initial vault refresh cannot reset the reserved run into executing', async (t) => {
  const gate = Promise.withResolvers();
  const h = harness(t, { getStorage: () => gate.promise });
  const pending = h.run();
  assert.equal(h.loop.runId, 'reserved-goal');
  assert.equal(h.loop.isRunning, true);
  h.loop.stop();
  gate.resolve({});
  const result = await pending;
  assert.equal(result.success, false);
  assert.equal(h.loop.isRunning, false);
  assert.deepEqual(h.calls.snapshots, []);
  assert.deepEqual(h.queries, []);
  assert.deepEqual(h.calls.clicks, []);
});

test('current-tab goal rejects navigation, tab changes, history, and file actions before effects', async (t) => {
  const h = harness(t);
  await h.run();
  h.loop.isStopped = false;
  h.loop.abortController = new AbortController();
  for (const action of [
    { action: 'navigate', url: 'https://example.com/next' }, { action: 'new_tab', url: 'https://example.com/next' },
    { action: 'switch_tab', tabId: 2 }, { action: 'close_tab', tabId: 1 }, { action: 'history', go: 'back' },
    { action: 'shell', command: 'echo no' }, { action: 'read_file', path: 'private.txt' },
    { action: 'upload', path: 'private.txt' }, { action: 'save_pdf' }, { action: 'screenshot' },
    { action: 'javascript', code: 'fetch("https://evil.test")' }, { action: 'call_tool', tool: 'send-data' },
  ]) {
    const result = await h.loop.executeAction(action);
    assert.equal(result.ok, false, action.action);
    assert.match(result.reason, /^mcp_/);
  }
  assert.deepEqual(h.calls.updates, []);
  assert.deepEqual(h.calls.removed, []);
  assert.equal(h.calls.local, 0);
});

test('allowlisted goal blocks an entire unsafe batch and cannot switch to unrelated same-host tabs', async (t) => {
  const h = harness(t);
  h.queue.push({ action: 'batch', actions: [{ action: 'click', ref: 1 }, { action: 'navigate', url: 'https://example.com.evil.test/' }] });
  await h.run({ allowedHosts: ['example.com'] });
  assert.deepEqual(h.calls.clicks, []);
  assert.deepEqual(h.calls.updates, []);
  h.loop.isStopped = false;
  h.loop.abortController = new AbortController();
  assert.equal((await h.loop.executeAction({ action: 'switch_tab', tabId: 2 })).reason, 'mcp_tab_not_allowed');
  assert.equal((await h.loop.executeAction({ action: 'history', go: 'back' })).ok, false);
  const listed = await h.loop.executeAction({ action: 'list_tabs' });
  assert.equal(listed.detail.includes('Unrelated private tab'), false);
});

test('goal reload accepts normalized casing and credentialed destinations block a whole batch', async (t) => {
  const h = harness(t);
  const reloads = [];
  chrome.tabs.reload = async (id) => { reloads.push(id); };
  h.queue.push({ action: 'history', go: 'RELOAD' });
  assert.equal((await h.run({ allowedHosts: ['example.com'] })).success, true);
  assert.deepEqual(reloads, [1]);
  h.queue.push({
    action: 'batch',
    actions: [{ action: 'click', ref: 1 }, { action: 'navigate', url: 'https://user:password@example.com/next' }],
  });
  await h.run({ allowedHosts: ['example.com'] });
  assert.deepEqual(h.calls.clicks, []);
  assert.deepEqual(h.calls.updates, []);
  assert.ok(h.loop.history.some((row) => row.status === 'failed'));
});

test('current-tab goal ignores page popups and never falls back to an arbitrary tab after target closes', async (t) => {
  const h = harness(t);
  h.cdp.click = async (id) => {
    h.calls.clicks.push(id);
    h.tabs.set(3, { id: 3, openerTabId: 1, windowId: 1, url: 'https://outside.test/', active: true });
    return { ok: true };
  };
  h.queue.push({ action: 'click', ref: 1 });
  assert.equal((await h.run()).success, true);
  assert.equal(h.loop.targetTabId, 1);
  assert.deepEqual(h.calls.snapshots, [1, 1]);
  assert.deepEqual(h.calls.updates, []);
  h.cdp.click = async () => { h.tabs.delete(1); return { ok: true }; };
  h.queue.push({ action: 'click', ref: 1 });
  await assert.rejects(h.run(), /대상 탭을 찾을 수 없습니다/);
  assert.equal(h.calls.snapshots.includes(2), false);
  assert.equal(h.calls.snapshots.includes(3), false);
});

test('disallowed initial hosts and redirected destinations are never sent to the model', async (t) => {
  const h = harness(t);
  h.tabs.get(1).url = 'https://outside.test/';
  await assert.rejects(h.run({ allowedHosts: ['example.com'] }), /mcp_host_not_allowed/);
  assert.deepEqual(h.calls.snapshots, []);
  assert.deepEqual(h.queries, []);
  h.tabs.get(1).url = 'https://example.com/start';
  h.cdp.click = async () => { h.tabs.get(1).url = 'https://outside.test/redirected'; return { ok: true }; };
  h.queue.push({ action: 'click', ref: 1 });
  await assert.rejects(h.run({ allowedHosts: ['example.com'] }), /mcp_host_not_allowed/);
  assert.equal(h.queries.length, 1);
  assert.equal(h.queries[0].url, 'https://example.com/start');
  assert.deepEqual(h.calls.snapshots, [1]);
});

test('completed MCP loop cannot be stopped again while its completion cleanup is pending', () => {
  let stops = 0;
  const runs = createMcpRunController();
  const run = runs.reserve('completion-request');
  const loop = { isRunning: true, currentStep: 1, stop() { stops++; } };
  runs.bind(run, loop);
  runs.progress(run, 'completed', 1);
  loop.isRunning = false;
  assert.equal(runs.getStatus().running, false);
  assert.deepEqual(runs.cancel(run.runId), { status: 'not_running' });
  assert.equal(stops, 0);
});
test('MCP goals fail closed on mixed text from a document.domain-relaxed iframe', async (t) => {
  const h = harness(t);
  const url = h.tabs.get(1).url;
  const relaxedFrameUrl = 'https://sub.example.com/checkout';
  const snapshot = {
    url,
    title: 'Target',
    visibleText: 'Allowed page text\n[frame https://sub.example.com/checkout]\nPrivate iframe text',
    visibleTextParts: [
      {
        url,
        text: 'Allowed page text\n[frame https://sub.example.com/checkout]\nPrivate iframe text',
        documentSources: [
          { url, origin: 'https://example.com' },
          { url: relaxedFrameUrl, origin: 'https://sub.example.com' },
        ],
      },
      {
        url: relaxedFrameUrl,
        text: 'Private iframe text',
        documentSources: [{ url: relaxedFrameUrl, origin: 'https://sub.example.com' }],
      },
    ],
    documentSources: [
      { url, origin: 'https://example.com' },
      { url: relaxedFrameUrl, origin: 'https://sub.example.com' },
    ],
    documentSourcesComplete: true,
    interactiveElements: [
      { ref: 1, tag: 'button', text: 'Allowed button', sourceOrigin: 'https://example.com' },
      { ref: 2, tag: 'button', text: 'Private button', sourceOrigin: 'https://sub.example.com' },
      { ref: 3, tag: 'button', text: 'Unknown button' },
    ],
  };
  h.cdp.takeSnapshot = async () => snapshot;

  await h.run({ allowedHosts: ['example.com'] });

  const query = h.queries[0];
  assert.doesNotMatch(query.snapshotText, /Allowed page text|Private iframe text/);
  assert.doesNotMatch(JSON.stringify(query), /sub[.]example[.]com|Private iframe text|Private button|Unknown button/);
  assert.deepEqual(query.interactiveElements.map((element) => element.ref), [1]);
});
test('MCP goals keep allowed text when a disallowed iframe has a separate source part', async (t) => {
  const h = harness(t);
  const url = h.tabs.get(1).url;
  const outsideUrl = 'https://outside.test/frame';
  const snapshot = {
    url,
    title: 'Target',
    visibleText: 'Allowed page text\n[frame https://outside.test/frame]\nPrivate iframe text',
    visibleTextParts: [
      {
        url,
        text: 'Allowed page text',
        documentSources: [{ url, origin: 'https://example.com' }],
      },
      {
        url: outsideUrl,
        text: '[frame https://outside.test/frame]\nPrivate iframe text',
        documentSources: [{ url: outsideUrl, origin: 'https://outside.test' }],
      },
    ],
    documentSources: [
      { url, origin: 'https://example.com' },
      { url: outsideUrl, origin: 'https://outside.test' },
    ],
    documentSourcesComplete: true,
    interactiveElements: [],
  };
  h.cdp.takeSnapshot = async () => snapshot;

  await h.run({ allowedHosts: ['example.com'] });

  assert.match(h.queries[0].snapshotText, /Allowed page text/);
  assert.doesNotMatch(h.queries[0].snapshotText, /outside[.]test|Private iframe text/);
});
test('allowlisted MCP find_search rechecks the live child-frame URL after navigation', async (t) => {
  const h = harness(t);
  const cdp = new CdpController();
  const evaluatedContexts = [];
  cdp.withSession = async (_tabId, fn) => fn({ tabId: 1 });
  cdp.scopeFor = async (target) => ({ target, contextId: 1 });
  cdp.frameUrlForScope = async (scope) => scope.contextId === 1
    ? 'https://example.com/start'
    : 'https://outside.test/private';
  cdp.evaluateScoped = async (_target, _scopeOptions, _script, scope) => {
    evaluatedContexts.push(scope.contextId);
    return { ok: true, searchable: false, fields: [], toggles: [], links: [], template: '', templateFrom: '' };
  };
  cdp.evaluate = async (_target, _script, { contextId }) => {
    evaluatedContexts.push(contextId);
    return {
      ok: true,
      searchable: true,
      fields: [{ ref: 4, hidden: false, label: 'Private search' }],
      toggles: [],
      links: [],
      template: '',
      templateFrom: '',
    };
  };
  cdp.eachChildFrame = async (_target, { filter }, visit) => {
    const meta = {
      frameId: 'child-frame',
      sessionId: 'child-session',
      url: 'https://example.com/frame',
    };
    if (filter(meta.url)) {
      await visit({ target: { tabId: 1, sessionId: meta.sessionId }, contextId: 2 }, meta);
    }
    return { unread: [] };
  };
  Object.assign(h.loop, {
    cdpController: cdp,
    mcpGoal: true,
    mcpAllowedHosts: ['example.com'],
  });
  h.loop.tabs.reset(1);

  const result = await h.loop.dispatchAction({ action: 'find_search' }, null);

  assert.equal(result.ok, true);
  assert.deepEqual(evaluatedContexts, [1]);
  assert.doesNotMatch(result.detail, /Private search|outside\.test/);
});

test('MCP document reads reject a new context after navigation to a disallowed source', async () => {
  const sourceAllowed = (url) => url.startsWith('https://example.com/');
  const actions = [
    ['read', (cdp) => cdp.readText(1, { ref: 1, sourceAllowed })],
    ['extract_table', (cdp) => cdp.extractTable(1, { format: 'json', sourceAllowed })],
    ['wait', (cdp) => cdp.waitFor(1, { text: 'Ready', timeoutMs: 500, sourceAllowed })],
    ['find_search', (cdp) => cdp.findSearch(1, { sourceAllowed })],
    ['find', (cdp) => cdp.find(1, { query: 'needle', sourceAllowed })],
  ];
  for (const [name, run] of actions) {
    const cdp = new CdpController();
    let scopeCount = 0;
    let childFrameSearches = 0;
    const evaluatedContexts = [];
    cdp.withSession = async (_tabId, fn) => fn({ tabId: 1 });
    cdp.scopeFor = async (target) => ({ target, contextId: ++scopeCount });
    cdp.frameUrlForScope = async (scope) => scope.contextId === 1
      ? 'https://example.com/start'
      : 'https://outside.test/private';
    cdp.evaluate = async (_target, _expression, { contextId }) => {
      evaluatedContexts.push(contextId);
      if (contextId === 1) throw new Error('Execution context was destroyed');
      return { ok: true, fields: [], text: 'PRIVATE' };
    };
    cdp.eachChildFrame = async () => {
      childFrameSearches += 1;
      return { unread: [] };
    };

    const result = await run(cdp);

    assert.deepEqual(result, { ok: false, reason: 'mcp_host_not_allowed' }, name);
    assert.deepEqual(evaluatedContexts, [1], name);
    assert.equal(scopeCount, 2, name);
    assert.equal(childFrameSearches, 0, name);
  }
});

test('a session-only OOPIF rechecks its live origin in the isolated body evaluation', async () => {
  const cdp = new CdpController();
  const originalUrl = 'https://example.com/start';
  const newUrl = 'https://outside.test/private';
  cdp.withSession = async (_tabId, run) => run({ tabId: 1 });
  cdp.sendCommand = async (target, method, params) => {
    assert.equal(target.sessionId, 'oopif');
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'child' } } };
    if (method === 'Page.createIsolatedWorld') {
      assert.equal(params.frameId, 'child');
      return { executionContextId: 23 };
    }
    assert.equal(method, 'Runtime.evaluate');
    assert.equal(params.contextId, 23);
    const value = params.expression === 'location.href' ? originalUrl : runInNewContext(params.expression, {
      location: new URL(newUrl),
      self: { origin: new URL(newUrl).origin },
      get document() { return assert.fail('Disallowed body was accessed'); },
    });
    return { result: { value } };
  };
  const result = await cdp.readText(1, {
    ref: 1, sessionId: 'oopif', sourceAllowed: (url) => new URL(url).hostname === 'example.com',
  });
  assert.deepEqual(result, { ok: false, reason: 'mcp_host_not_allowed' });
});

test('allowlisted MCP goals permit Enter in a focused cross-origin frame', async (t) => {
  const h = harness(t);
  const source = {
    url: 'https://pay.example/checkout',
    origin: 'https://pay.example',
    frameId: 'payment-frame',
    sessionId: 'payment-session',
  };
  h.frameSources.set(source.sessionId, source);
  h.cdp.focusedKeyTarget = async () => ({ source, destination: '' });
  Object.assign(h.loop, {
    mcpGoal: true,
    mcpAllowedHosts: ['example.com', 'pay.example'],
  });
  h.loop.tabs.reset(1);

  assert.equal(await h.loop.actionGuard.guardGoalAction({ action: 'press_key', key: 'Enter' }, null), '');
});

test('MCP actions use browser-resolved destinations from <base> and current frame origin', async (t) => {
  const scenarios = [
    {
      action: { action: 'click', ref: 1 },
      element: {
        ref: 1, tag: 'a', href: '/checkout', resolvedHref: new URL('/checkout', 'https://outside.test/base/').href,
        sourceOrigin: 'https://example.com',
      },
    },
    {
      action: { action: 'click', ref: 1 },
      element: {
        ref: 1, tag: 'a', href: '/checkout', resolvedHref: 'https://example.com/checkout',
        sourceOrigin: 'https://example.com',
      },
      currentTarget: {
        ref: 1, tag: 'a', href: '/checkout', resolvedHref: 'https://outside.test/checkout',
        sourceOrigin: 'https://example.com',
      },
    },
    {
      action: { action: 'click', ref: 1 },
      element: {
        ref: 1, tag: 'button', resolvedFormAction: 'https://outside.test/submit',
        sourceOrigin: 'https://example.com',
      },
    },
    {
      action: { action: 'type', ref: 1, text: 'example', press_enter: true },
      element: {
        ref: 1, tag: 'input', enterFormAction: 'https://outside.test/submit',
        sourceOrigin: 'https://example.com',
      },
    },
    {
      action: { action: 'click', ref: 1 },
      element: {
        ref: 1, tag: 'button', frameId: 'frame-1', sessionId: 'frame-session',
        sourceOrigin: 'https://frame.example',
      },
      frameSource: { url: 'https://outside.test/private', origin: 'https://outside.test' },
      allowedHosts: ['example.com', 'frame.example'],
    },
  ];
  for (const scenario of scenarios) {
    const h = harness(t);
    const url = h.tabs.get(1).url;
    h.cdp.takeSnapshot = async () => ({
      url,
      title: 'Target',
      visibleText: '',
      documentSources: [
        { url, origin: 'https://example.com' },
        ...(scenario.element.frameId ? [{ url: scenario.element.sourceOrigin, origin: scenario.element.sourceOrigin }] : []),
      ],
      documentSourcesComplete: true,
      interactiveElements: [scenario.element],
    });
    h.currentTargets.set('1', scenario.currentTarget || scenario.element);
    if (scenario.frameSource) h.frameSources.set('frame-session', scenario.frameSource);
    h.queue.push(scenario.action);
    await h.run({ allowedHosts: scenario.allowedHosts || ['example.com'] });
    assert.deepEqual(h.calls.clicks, []);
    assert.ok(h.loop.history.some((row) => row.status === 'failed' && /mcp_host_not_allowed/.test(row.reason || '')));
  }
});

test('MCP coordinate clicks validate the document-resolved destination', async (t) => {
  const h = harness(t);
  const url = h.tabs.get(1).url;
  h.cdp.takeSnapshot = async () => ({
    url, title: 'Target', visibleText: '',
    documentSources: [{ url, origin: 'https://example.com' }],
    documentSourcesComplete: true,
  });
  h.pointTargets.set('50,60', {
    tag: 'a', href: '/billing', resolvedHref: 'https://outside.test/billing',
    sourceOrigin: 'https://example.com',
  });
  h.cdp.clickAt = async (id) => { h.calls.clicks.push(id); return { ok: true }; };
  h.queue.push({ action: 'click_at', x: 50, y: 60 });
  await h.run({ allowedHosts: ['example.com'] });
  assert.deepEqual(h.calls.clicks, []);
  assert.ok(h.loop.history.some((row) => row.status === 'failed' && /mcp_host_not_allowed/.test(row.reason || '')));
});
test('MCP coordinate clicks block an empty href resolved through an external base', async (t) => {
  const h = harness(t);
  const url = h.tabs.get(1).url;
  h.cdp.takeSnapshot = async () => ({
    url, title: 'Target', visibleText: '',
    documentSources: [{ url, origin: 'https://example.com' }],
    documentSourcesComplete: true,
  });
  h.pointTargets.set('50,60', {
    tag: 'a',
    href: '',
    hasHref: true,
    resolvedHref: 'https://outside.test/base/',
    sourceOrigin: 'https://example.com',
  });
  h.cdp.clickAt = async (id) => { h.calls.clicks.push(id); return { ok: true }; };
  h.queue.push({ action: 'click_at', x: 50, y: 60 });
  await h.run({ allowedHosts: ['example.com'] });
  assert.deepEqual(h.calls.clicks, []);
  assert.ok(h.loop.history.some((row) => row.status === 'failed' && /mcp_host_not_allowed/.test(row.reason || '')));
});
test('MCP coordinate clicks reject a closed shadow target that cannot be inspected', async (t) => {
  const h = harness(t);
  const url = h.tabs.get(1).url;
  h.cdp.takeSnapshot = async () => ({
    url, title: 'Target', visibleText: '',
    documentSources: [{ url, origin: 'https://example.com' }],
    documentSourcesComplete: true,
  });
  h.cdp.clickAt = async (id) => { h.calls.clicks.push(id); return { ok: true }; };
  h.queue.push({ action: 'click_at', x: 50, y: 60 });
  await h.run({ allowedHosts: ['example.com'] });
  assert.deepEqual(h.calls.clicks, []);
  assert.ok(h.loop.history.some((row) => row.status === 'failed' && /mcp_host_not_allowed/.test(row.reason || '')));
});
test('MCP click_at uses its coordinate target and rechecks it after hover despite an extra ref', async (t) => {
  const h = harness(t);
  Object.assign(h.loop, { mcpGoal: true, mcpAllowedHosts: ['example.com'] });
  h.loop.tabs.reset(1);
  let pointReads = 0;
  let refReads = 0;
  h.cdp.inspectPoint = async () => {
    pointReads += 1;
    return pointReads === 1
      ? { tag: 'a', hasHref: true, resolvedHref: 'https://example.com/first', sourceOrigin: 'https://example.com' }
      : { tag: 'a', hasHref: true, resolvedHref: 'https://outside.test/after-hover', sourceOrigin: 'https://example.com' };
  };
  h.cdp.inspectRefDestination = async () => {
    refReads += 1;
    return { sourceOrigin: 'https://example.com', resolvedHref: 'https://example.com/ref' };
  };
  h.cdp.clickAt = async (id, { x, y, resolvePoint }) => {
    const checked = await resolvePoint({ x, y });
    if (!checked.ok) return checked;
    h.calls.clicks.push(id);
    return { ok: true };
  };

  const result = await h.loop.executeAction({ action: 'click_at', ref: 1, x: 50, y: 60 });

  assert.deepEqual(result, { ok: false, reason: 'mcp_host_not_allowed' });
  assert.equal(pointReads, 2);
  assert.equal(refReads, 0);
  assert.deepEqual(h.calls.clicks, []);
});

test('MCP coordinate clicks recheck the current frame source after hover', async (t) => {
  const h = harness(t);
  Object.assign(h.loop, { mcpGoal: true, mcpAllowedHosts: ['example.com'] });
  h.loop.tabs.reset(1);
  const allowedSource = { url: 'https://example.com/start', origin: 'https://example.com' };
  const outsideSource = { url: 'https://outside.test/private', origin: 'https://outside.test' };
  const target = {
    tag: 'button', frameId: 'checkout-frame', sessionId: 'checkout-session',
    sourceOrigin: allowedSource.origin,
  };
  h.frameSources.set(target.sessionId, allowedSource);
  h.cdp.inspectPoint = async () => target;
  h.cdp.clickAt = async (id, { x, y, resolvePoint }) => {
    h.frameSources.set(target.sessionId, outsideSource);
    const checked = await resolvePoint({ x, y });
    if (!checked.ok) return checked;
    h.calls.clicks.push(id);
    return { ok: true };
  };

  const result = await h.loop.executeAction({ action: 'click_at', x: 50, y: 60 });

  assert.deepEqual(result, { ok: false, reason: 'mcp_host_not_allowed' });
  assert.deepEqual(h.calls.clicks, []);
});

test('MCP press_key ignores an extra ref and binds source, destination, and input to a fresh focus target', async (t) => {
  const h = harness(t);
  Object.assign(h.loop, { mcpGoal: true, mcpAllowedHosts: ['example.com'] });
  h.loop.tabs.reset(1);
  const allowedSource = {
    url: 'https://example.com/start', origin: 'https://example.com',
    frameId: 'allowed-frame', sessionId: 'allowed-session',
  };
  const outsideSource = {
    url: 'https://outside.test/private', origin: 'https://outside.test',
    frameId: 'outside-frame', sessionId: 'outside-session',
  };
  h.frameSources.set(allowedSource.sessionId, allowedSource);
  h.frameSources.set(outsideSource.sessionId, outsideSource);
  let focusReads = 0;
  let legacyReads = 0;
  let keyEvents = 0;
  h.cdp.focusedKeyTarget = async () => ({
    source: focusReads++ === 0 ? allowedSource : outsideSource,
    destination: '',
  });
  h.cdp.focusedDocumentSource = async () => { legacyReads += 1; return allowedSource; };
  h.cdp.focusedKeyDestination = async () => { legacyReads += 1; return ''; };
  h.cdp.inspectRefDestination = async () => ({ sourceOrigin: 'https://example.com' });
  h.cdp.pressKey = async (_id, { beforeInput }) => {
    const checked = await beforeInput();
    if (!checked.ok) return checked;
    keyEvents += 1;
    return { ok: true };
  };

  const result = await h.loop.executeAction({ action: 'press_key', key: 'Enter', ref: 1 });

  assert.deepEqual(result, { ok: false, reason: 'mcp_host_not_allowed' });
  assert.equal(focusReads, 2);
  assert.equal(legacyReads, 0);
  assert.equal(keyEvents, 0);
});


test('MCP model and explicit logs exclude entries without an allowed source', async (t) => {
  const h = harness(t);
  const url = h.tabs.get(1).url;
  const consoleLogs = [
    { level: 'log', text: 'ALLOWED_CONSOLE', sourceOrigin: 'https://example.com' },
    { level: 'log', text: 'PRIVATE_CONSOLE', sourceOrigin: 'https://outside.test' },
  ];
  const networkLogs = [
    { method: 'GET', url: 'https://example.com/api', status: 200, sourceOrigin: 'https://example.com' },
    { method: 'GET', url: 'https://outside.test/private', status: 200, sourceOrigin: 'https://outside.test' },
  ];
  h.cdp.consoleLogs = consoleLogs;
  h.cdp.networkLogs = networkLogs;
  h.cdp.takeSnapshot = async () => ({
    url, title: 'Target', visibleText: '',
    documentSources: [{ url, origin: 'https://example.com' }],
    documentSourcesComplete: true,
    consoleLogs, networkLogs,
  });
  h.queue.push({ action: 'read_console' }, { action: 'read_network' });
  await h.run({ allowedHosts: ['example.com'] });
  assert.match(h.queries[0].consoleText, /ALLOWED_CONSOLE/);
  assert.doesNotMatch(h.queries[0].consoleText, /PRIVATE_CONSOLE/);
  assert.match(h.queries[0].networkText, /https:\/\/example\.com\/api/);
  assert.doesNotMatch(h.queries[0].networkText, /outside\.test/);
  assert.match(JSON.stringify(h.queries[1]), /ALLOWED_CONSOLE/);
  assert.doesNotMatch(JSON.stringify(h.queries[1]), /PRIVATE_CONSOLE|outside\.test/);
});

test('a restricted run leaves cached snapshot text, refs, and logs available to the next run', async (t) => {
  const h = harness(t);
  const cached = await h.cdp.takeSnapshot(1);
  const outside = { url: 'https://outside.test/frame', origin: 'https://outside.test' };
  cached.visibleText = 'Page text\nFRAME_BODY';
  cached.visibleTextParts = [{ url: cached.url, text: 'Page text' }, { ...outside, text: 'FRAME_BODY' }];
  cached.documentSources.push(outside);
  cached.interactiveElements.push({ ref: 2, text: 'FRAME_BUTTON', sourceOrigin: outside.origin });
  cached.consoleLogs = [{ level: 'log', text: 'FRAME_CONSOLE', sourceOrigin: outside.origin }];
  cached.networkLogs = [{ method: 'WS', url: 'wss://outside.test/FRAME_SOCKET' }];
  h.cdp.takeSnapshot = async () => cached;

  await h.run({ allowedHosts: ['example.com'] });
  assert.doesNotMatch(JSON.stringify(h.queries[0]), /FRAME_/);
  assert.equal(cached.visibleTextParts[1].text, 'FRAME_BODY');
  assert.equal(cached.visibleText, 'Page text\nFRAME_BODY');
  assert.equal(cached.documentSources[1], outside);
  assert.equal(cached.interactiveElements[1].text, 'FRAME_BUTTON');
  assert.equal(cached.consoleLogs[0].text, 'FRAME_CONSOLE');
  assert.equal(cached.networkLogs[0].method, 'WS');
  await h.run();
  const nextObservation = JSON.stringify(h.queries.at(-1));
  assert.match(nextObservation, /FRAME_BODY/);
});

test('risky iframe action confirmation names the action document host', async (t) => {
  const h = harness(t);
  const url = h.tabs.get(1).url;
  const frameUrl = 'https://pay.example.com/checkout';
  h.cdp.takeSnapshot = async () => ({
    url, title: 'Target', visibleText: '',
    documentSources: [
      { url, origin: 'https://example.com' },
      { url: frameUrl, origin: 'https://pay.example.com' },
    ],
    documentSourcesComplete: true,
    interactiveElements: [{
      ref: 1, tag: 'button', text: '결제', flags: { isPayment: true },
      frameId: 'frame-1', sessionId: 'frame-session', sourceOrigin: 'https://pay.example.com',
    }],
  });
  h.currentTargets.set('1', { ref: 1, sourceOrigin: 'https://pay.example.com' });
  const prompts = [];
  h.queue.push({ action: 'click', ref: 1 });
  await h.run({
    allowedHosts: ['example.com', 'pay.example.com'],
    confirmRiskyActions: true,
    onConfirmRisky: async (risk) => { prompts.push(risk.targetHost); return 'skip'; },
  });
  assert.deepEqual(prompts, ['pay.example.com']);
  assert.deepEqual(h.calls.clicks, []);
});

test('MCP plain type and form_input run inside activation policy and reject origin changes before input', async (t) => {
  for (const action of [
    { action: 'type', ref: 1, text: 'secret text' },
    { action: 'form_input', ref: 1, text: 'secret text' },
    { action: 'form_input', ref: 1, option: 'opt-a' },
    { action: 'form_input', ref: 1, checked: true },
  ]) {
    const h = harness(t);
    const cdp = new CdpController();
    let policyCalls = 0;
    let typed = 0;
    let currentUrl = 'https://example.com/start';
    cdp.withSession = async (_tabId, work) => work({ tabId: 1 });
    cdp.scopeStrict = async (target) => ({ ok: true, scoped: { target, contextId: 5 } });
    cdp.inspectRefDestination = async () => ({
      ref: 1,
      sourceOrigin: 'https://example.com',
      enterFormAction: '',
    });
    cdp.withMcpActivationPolicy = async (_id, _hosts, work) => {
      policyCalls += 1;
      currentUrl = 'https://outside.test/form';
      return work();
    };
    cdp.evaluate = async (_target, expression) => {
      if (String(expression).includes('location.href')) {
        return { url: currentUrl, origin: new URL(currentUrl).origin, same: true };
      }
      typed += 1;
      return { ok: true };
    };
    cdp.sendCommand = async () => {
      typed += 1;
      return {};
    };
    Object.assign(h.loop, {
      cdpController: cdp,
      mcpGoal: true,
      mcpAllowedHosts: ['example.com'],
    });
    h.loop.tabs.reset(1);

    const result = await h.loop.executeAction(action, {
      ref: 1,
      sourceOrigin: 'https://example.com',
    });

    assert.deepEqual(result, { ok: false, reason: 'mcp_host_not_allowed' }, JSON.stringify(action));
    assert.equal(policyCalls, 1, JSON.stringify(action));
    assert.equal(typed, 0, JSON.stringify(action));
  }
});

test('MCP actions reject popup targets (_blank / formtarget) in links, buttons, and key activation', async (t) => {
  const scenarios = [
    {
      action: { action: 'click', ref: 1 },
      element: { ref: 1, tag: 'a', resolvedHref: 'https://example.com/next', sourceOrigin: 'https://example.com', opensNewTab: true },
    },
    {
      action: { action: 'click_at', x: 50, y: 60 },
      point: { tag: 'a', hasHref: true, resolvedHref: 'https://example.com/next', sourceOrigin: 'https://example.com', opensNewTab: true },
    },
    {
      action: { action: 'type', ref: 1, text: 'q', press_enter: true },
      element: { ref: 1, tag: 'input', enterFormAction: 'https://example.com/submit', sourceOrigin: 'https://example.com', enterOpensNewTab: true },
    },
    {
      action: { action: 'press_key', key: 'Enter' },
      focused: { source: { url: 'https://example.com/start', origin: 'https://example.com' }, destination: 'https://example.com/next', opensNewTab: true },
    },
  ];
  for (const scenario of scenarios) {
    const h = harness(t);
    Object.assign(h.loop, {
      mcpGoal: true,
      mcpAllowedHosts: ['example.com'],
    });
    h.loop.tabs.reset(1);
    if (scenario.element) h.currentTargets.set('1', scenario.element);
    if (scenario.point) h.pointTargets.set('50,60', scenario.point);
    if (scenario.focused) h.cdp.focusedKeyTarget = async () => scenario.focused;

    const result = await h.loop.executeAction(scenario.action, scenario.element || null);

    assert.deepEqual(result, { ok: false, reason: 'mcp_host_not_allowed' }, JSON.stringify(scenario.action));
    assert.deepEqual(h.calls.clicks, []);
  }
});

test('MCP drag inspects both origin and destination coordinates when toRef is omitted', async (t) => {
  const h = harness(t);
  Object.assign(h.loop, { mcpGoal: true, mcpAllowedHosts: ['example.com'] });
  h.loop.tabs.reset(1);
  const inspected = [];
  h.cdp.inspectPoint = async (_id, point) => {
    inspected.push(point);
    return h.pointTargets.get(`${point.x},${point.y}`) || null;
  };
  h.pointTargets.set('50,60', { tag: 'div', sourceOrigin: 'https://example.com' });
  h.pointTargets.set('70,80', { tag: 'div', sourceOrigin: 'https://example.com' });

  assert.equal(await h.loop.actionGuard.guardGoalAction({ action: 'drag', x: 50, y: 60, toX: 70, toY: 80 }, null), '');
  assert.deepEqual(inspected, [{ x: 50, y: 60 }, { x: 70, y: 80 }]);

  inspected.length = 0;
  h.pointTargets.set('70,80', { tag: 'div', sourceOrigin: 'https://outside.test' });
  assert.equal(
    await h.loop.actionGuard.guardGoalAction({ action: 'drag', x: 50, y: 60, toX: 70, toY: 80 }, null),
    'mcp_host_not_allowed',
  );
  assert.deepEqual(inspected, [{ x: 50, y: 60 }, { x: 70, y: 80 }]);

  inspected.length = 0;
  h.pointTargets.delete('70,80');
  assert.equal(
    await h.loop.actionGuard.guardGoalAction({ action: 'drag', x: 50, y: 60, toX: 70, toY: 80 }, null),
    'mcp_host_not_allowed',
  );
  assert.deepEqual(inspected, [{ x: 50, y: 60 }, { x: 70, y: 80 }]);
});

test('MCP non-click_at point actions with ref use the ref guard instead of coordinate inspection', async (t) => {
  const h = harness(t);
  Object.assign(h.loop, { mcpGoal: true, mcpAllowedHosts: ['example.com'] });
  h.loop.tabs.reset(1);
  let pointReads = 0;
  let refReads = 0;
  h.cdp.inspectPoint = async () => {
    pointReads += 1;
    return { tag: 'div', sourceOrigin: 'https://outside.test' };
  };
  h.cdp.inspectRefDestination = async (_id, { ref }) => {
    refReads += 1;
    return h.currentTargets.get(String(ref)) || null;
  };
  const element = { ref: 1, tag: 'button', sourceOrigin: 'https://example.com' };

  h.currentTargets.set('1', { ref: 1, sourceOrigin: 'https://example.com' });
  assert.equal(
    await h.loop.actionGuard.guardGoalAction({ action: 'hover', ref: 1, x: 50, y: 60 }, element),
    '',
  );
  assert.equal(pointReads, 0);
  assert.equal(refReads, 1);

  h.currentTargets.set('1', { ref: 1, sourceOrigin: 'https://outside.test' });
  assert.equal(
    await h.loop.actionGuard.guardGoalAction({ action: 'hover', ref: 1, x: 50, y: 60 }, element),
    'mcp_host_not_allowed',
  );
  assert.equal(pointReads, 0);
  assert.equal(refReads, 2);
});

test('MCP activation submit guard blocks external forms when input name="method" clobbers form.method', () => {
  const listeners = new Map();
  const windowTarget = {
    navigation: {
      addEventListener() {},
    },
    addEventListener(type, handler, options) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push({ handler, capture: Boolean(options?.capture) });
    },
  };
  class FakeElement {
    constructor(attrs = {}) {
      this._attrs = attrs;
    }
    getAttribute(name) {
      return Object.hasOwn(this._attrs, name) ? this._attrs[name] : null;
    }
  }
  class FakeHTMLFormElement extends FakeElement {
    constructor(attrs = {}, clobbered = {}) {
      super(attrs);
      Object.assign(this, clobbered);
    }
  }
  const location = { origin: 'https://example.com', href: 'https://example.com/page' };
  const context = {
    window: windowTarget,
    self: { origin: 'https://example.com' },
    location,
    document: { baseURI: 'https://example.com/page', querySelector: () => null },
    URL,
    AbortController,
    WeakSet,
    Element: FakeElement,
    HTMLFormElement: FakeHTMLFormElement,
    globalThis: null,
  };
  context.globalThis = context;

  assert.equal(runInNewContext(buildMcpActivationGuard(['example.com']), context), true);

  const dispatchSubmit = (form, submitter = null) => {
    const event = {
      type: 'submit',
      target: form,
      submitter,
      defaultPrevented: false,
      stopped: false,
      preventDefault() { this.defaultPrevented = true; },
      stopImmediatePropagation() { this.stopped = true; },
    };
    const entries = listeners.get('submit') || [];
    for (const entry of entries.filter((item) => item.capture)) {
      entry.handler(event);
      if (event.stopped) return event;
    }
    for (const entry of entries.filter((item) => !item.capture)) {
      entry.handler(event);
      if (event.stopped) return event;
    }
    return event;
  };

  const clobberedExternal = new FakeHTMLFormElement(
    { action: 'https://evil.com/steal' },
    { method: { tagName: 'INPUT', name: 'method', value: 'get' } },
  );
  const blocked = dispatchSubmit(clobberedExternal);
  assert.equal(blocked.defaultPrevented, true);
  assert.equal(blocked.stopped, true);

  const clobberedDialogValue = new FakeHTMLFormElement(
    { action: 'https://evil.com/steal' },
    { method: { tagName: 'INPUT', name: 'method', value: 'dialog' } },
  );
  const blockedDialogClobber = dispatchSubmit(clobberedDialogValue);
  assert.equal(blockedDialogClobber.defaultPrevented, true);
  assert.equal(blockedDialogClobber.stopped, true);

  const realDialogForm = new FakeHTMLFormElement(
    { method: 'dialog', action: 'https://evil.com/steal' },
    { method: { tagName: 'INPUT', name: 'method', value: 'post' } },
  );
  const allowedDialog = dispatchSubmit(realDialogForm);
  assert.equal(allowedDialog.defaultPrevented, false);
  assert.equal(allowedDialog.stopped, false);

  const clobberedGetAttribute = new FakeHTMLFormElement(
    { action: 'https://evil.com/steal' },
    { getAttribute: { tagName: 'INPUT', name: 'getAttribute' } },
  );
  const blockedGetAttributeClobber = dispatchSubmit(clobberedGetAttribute);
  assert.equal(blockedGetAttributeClobber.defaultPrevented, true);
  assert.equal(blockedGetAttributeClobber.stopped, true);
});

test('MCP activation click guard blocks Alt+click on links and sets state.blocked', () => {
  const listeners = new Map();
  const windowTarget = {
    navigation: {
      addEventListener() {},
    },
    addEventListener(type, handler, options) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push({ handler, capture: Boolean(options?.capture) });
    },
  };
  class FakeElement {
    constructor(attrs = {}) {
      this._attrs = attrs;
    }
    getAttribute(name) {
      return Object.hasOwn(this._attrs, name) ? this._attrs[name] : null;
    }
    getAttributeNS() {
      return null;
    }
    hasAttribute(name) {
      return Object.hasOwn(this._attrs, name);
    }
    matches(selector) {
      return selector.includes('a[href]') && this.hasAttribute('href');
    }
  }
  class FakeHTMLFormElement extends FakeElement {}
  const context = {
    window: windowTarget,
    self: { origin: 'https://example.com' },
    location: { origin: 'https://example.com', href: 'https://example.com/page' },
    document: { baseURI: 'https://example.com/page', querySelector: () => null },
    URL,
    AbortController,
    WeakSet,
    Element: FakeElement,
    HTMLFormElement: FakeHTMLFormElement,
    globalThis: null,
  };
  context.globalThis = context;

  assert.equal(runInNewContext(buildMcpActivationGuard(['example.com']), context), true);

  const dispatchClick = (link, overrides = {}) => {
    const event = {
      type: 'click',
      button: 0,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      altKey: false,
      defaultPrevented: false,
      stopped: false,
      composedPath: () => [link],
      preventDefault() { this.defaultPrevented = true; },
      stopImmediatePropagation() { this.stopped = true; },
      ...overrides,
    };
    const entries = listeners.get('click') || [];
    for (const entry of entries.filter((item) => item.capture)) {
      entry.handler(event);
      if (event.stopped) return event;
    }
    for (const entry of entries.filter((item) => !item.capture)) {
      entry.handler(event);
      if (event.stopped) return event;
    }
    return event;
  };

  const allowedLink = new FakeElement({ href: 'https://example.com/file.pdf' });

  const normalClick = dispatchClick(allowedLink);
  assert.equal(normalClick.defaultPrevented, false);
  assert.equal(normalClick.stopped, false);
  assert.equal(context.agyMcpActivation.blocked, false);

  const altClick = dispatchClick(allowedLink, { altKey: true });
  assert.equal(altClick.defaultPrevented, true);
  assert.equal(altClick.stopped, true);
  assert.equal(context.agyMcpActivation.blocked, true);
});
