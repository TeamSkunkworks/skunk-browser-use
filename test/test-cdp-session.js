import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import timersPromises from 'node:timers/promises';
import * as cdpController from '../extension/agent/cdp/cdp-controller.js';
import { DIALOG_MESSAGE_CAP } from '../extension/agent/page-tools.js';
import { buildObservation } from '../bridge/backends/agy-client.js';
import { AgentLoop } from '../extension/agent/loop/agent-loop.js';
import { createSecretVault } from '../extension/settings/secret-values.js';
import { MAX_FRAME_PROBES } from '../extension/agent/snapshot/dom-snapshot.js';

const { CdpController, FRAME_READ_TIMEOUT_MS, MAX_FRAME_CONCURRENCY } = cdpController;

test('a failed tab switch releases the new debugger and all four Chrome listeners', async (t) => {
  const previousChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = previousChrome; });
  for (const method of ['Page.enable', 'Runtime.enable', 'Target.setAutoAttach', 'initialization exception']) {
    await t.test(method, async () => {
      const attachments = new Set();
      const createEvent = () => {
        const listeners = new Set();
        return {
          listeners,
          addListener: (listener) => listeners.add(listener),
          removeListener: (listener) => listeners.delete(listener),
        };
      };
      const events = Array.from({ length: 4 }, createEvent);
      const failure = new Error(method);
      let interrupted = false;
      globalThis.chrome = {
        runtime: {},
        debugger: {
          attach: async ({ tabId }) => { attachments.add(tabId); },
          detach: async ({ tabId }) => { attachments.delete(tabId); },
          onEvent: events[0],
          onDetach: events[1],
          sendCommand: ({ tabId }, command, _params, callback) => {
            if (tabId === 2 && command === method) {
              assert.deepEqual(events.map(({ listeners }) => listeners.size), [1, 1, 1, 1]);
              interrupted = true;
            }
            callback({});
          },
        },
        tabs: { onCreated: events[2], onRemoved: events[3] },
      };
      const controller = new CdpController();
      const previousToken = await controller.beginSession(1);
      if (method === 'initialization exception') {
        const sendCommand = controller.sendCommand.bind(controller);
        controller.sendCommand = (target, command, ...args) => {
          if (target.tabId === 2 && command === 'Page.enable') throw failure;
          return sendCommand(target, command, ...args);
        };
      }

      await assert.rejects(controller.beginSession(2, {
        assertActive() { if (interrupted) throw failure; },
      }), (error) => error === failure);
      assert.equal(controller.session, null);
      assert.deepEqual([...attachments], []);
      assert.deepEqual(events.map(({ listeners }) => listeners.size), [0, 0, 0, 0]);

      const token = await controller.beginSession(3);
      await controller.endSession(previousToken);
      assert.deepEqual([...attachments], [3]);
      await controller.endSession(token);
    });
  }
});

test('main document reports same-document fragment changes without changing its ID', async () => {
  const controller = new CdpController();
  controller.withSession = (tabId, work) => work({ tabId });
  const frame = { id: 'main', loaderId: 'loader', url: 'https://example.com/' };
  controller.sendCommand = async () => ({ frameTree: { frame } });

  const initial = await controller.readMainDocument(1);
  frame.urlFragment = '#/items/2';
  const current = await controller.readMainDocument(1);
  assert.equal(current.id, initial.id);
  assert.equal(current.url, 'https://example.com/#/items/2');

  frame.url = current.url;
  assert.equal((await controller.readMainDocument(1)).url, current.url);
});

test('key destination is unknown when a closed shadow root holds focus or cannot be read', async () => {
  const controller = new CdpController();
  controller.withSession = (tabId, work) => work({ tabId });
  controller.focusedElementScope = async (target) => ({
    target,
    contextId: 1,
    objectId: 'host',
    objectGroup: 'focus',
    node: { shadowRoots: [{ shadowRootType: 'closed', backendNodeId: 42 }] },
  });
  let hasInnerFocus;
  controller.sendCommand = async (_target, method, params) => {
    switch (method) {
      case 'Runtime.evaluate':
        return { result: { objectId: 'host' } };
      case 'DOM.describeNode':
        return {
          node: params.pierce === true
            ? { shadowRoots: [{ shadowRootType: 'closed', backendNodeId: 42 }] }
            : {},
        };
      case 'DOM.resolveNode':
        return { object: { objectId: 'shadow' } };
      case 'Runtime.callFunctionOn':
        if (params.objectId === 'host') return { result: { value: '' } };
        return hasInnerFocus === undefined
          ? { exceptionDetails: { text: 'Execution context was destroyed' } }
          : { result: { value: hasInnerFocus } };
      default:
        return {};
    }
  };

  for (const key of ['Enter', 'Space']) {
    hasInnerFocus = true;
    assert.equal(await controller.focusedKeyDestination(1, { key }), null);
    hasInnerFocus = false;
    assert.equal(await controller.focusedKeyDestination(1, { key }), '');
    hasInnerFocus = undefined;
    assert.equal(await controller.focusedKeyDestination(1, { key }), null);
  }
});

test('OOPIF console logs use session-scoped execution-context origins and omit unknown origins', async (t) => {
  const previousChrome = globalThis.chrome;
  const eventListeners = new Set();
  globalThis.chrome = {
    runtime: {},
    debugger: {
      attach: async () => {},
      detach: async () => {},
      sendCommand: (_target, _method, _params, callback) => callback({}),
      onEvent: {
        addListener: (listener) => eventListeners.add(listener),
        removeListener: (listener) => eventListeners.delete(listener),
      },
      onDetach: { addListener() {}, removeListener() {} },
    },
  };
  const controller = new CdpController();
  t.after(async () => {
    await controller.endSession();
    globalThis.chrome = previousChrome;
  });
  await controller.beginSession(1);
  const emit = (source, method, params) => {
    for (const listener of eventListeners) listener(source, method, params);
  };
  emit({ tabId: 1 }, 'Runtime.executionContextCreated', {
    context: { id: 8, origin: 'https://example.com', auxData: { frameId: 'main-frame' } },
  });
  emit({ tabId: 1 }, 'Target.attachedToTarget', {
    sessionId: 'child-session',
    targetInfo: { targetId: 'child-frame', type: 'iframe', url: 'https://example.com/start' },
  });
  emit({ tabId: 1, sessionId: 'child-session' }, 'Runtime.executionContextCreated', {
    context: { id: 7, origin: 'https://example.com', auxData: { frameId: 'child-frame' } },
  });
  emit({ tabId: 1, sessionId: 'child-session' }, 'Page.frameNavigated', {
    frame: { id: 'child-frame', url: 'https://outside.test/private' },
  });
  emit({ tabId: 1, sessionId: 'child-session' }, 'Runtime.executionContextDestroyed', { executionContextId: 7 });
  emit({ tabId: 1, sessionId: 'child-session' }, 'Runtime.executionContextCreated', {
    context: { id: 8, origin: 'https://outside.test', auxData: { frameId: 'child-frame' } },
  });
  emit({ tabId: 1 }, 'Runtime.consoleAPICalled', {
    executionContextId: 8, type: 'log', args: [{ type: 'string', value: 'main log' }],
  });
  emit({ tabId: 1, sessionId: 'child-session' }, 'Runtime.consoleAPICalled', {
    executionContextId: 8, type: 'log', args: [{ type: 'string', value: 'frame log' }],
  });
  emit({ tabId: 1, sessionId: 'child-session' }, 'Runtime.consoleAPICalled', {
    executionContextId: 9, type: 'log', args: [{ type: 'string', value: 'unknown origin log' }],
  });

  assert.deepEqual(controller.consoleLogs.map(({ text, sourceOrigin }) => ({ text, sourceOrigin })), [
    { text: 'main log', sourceOrigin: 'https://example.com' },
    { text: 'frame log', sourceOrigin: 'https://outside.test' },
  ]);
});

test('recent downloads track attached popups without accepting events from other tabs', async (t) => {
  const previousChrome = globalThis.chrome;
  const popupAttach = Promise.withResolvers();
  let emit;
  let detach;
  globalThis.chrome = {
    runtime: {},
    debugger: {
      attach: ({ tabId }) => tabId === 2 ? popupAttach.promise : Promise.resolve(),
      detach: async () => {},
      sendCommand: (_target, _method, _params, callback) => callback({}),
      onEvent: { addListener: (listener) => { emit = listener; }, removeListener() {} },
      onDetach: { addListener: (listener) => { detach = listener; }, removeListener() {} },
    },
  };
  const controller = new CdpController();
  t.after(async () => {
    await controller.endSession();
    globalThis.chrome = previousChrome;
  });
  await controller.beginSession(1);

  const popup = { tabId: 2 };
  const unrelated = { tabId: 3 };
  const download = {
    guid: 'popup-file',
    suggestedFilename: 'report.pdf',
    url: 'https://popup.example/report?token=secret',
  };
  const attaching = controller.attachPopupTab(popup.tabId, 1, controller.session);
  emit(popup, 'Page.downloadWillBegin', { ...download, guid: 'before-attach' });
  popupAttach.resolve();
  await attaching;
  emit(popup, 'Page.downloadProgress', { guid: 'before-attach', state: 'completed' });
  emit(unrelated, 'Page.downloadWillBegin', { ...download, guid: 'unrelated-file' });
  assert.equal(controller.downloadDetail(), '');

  emit(popup, 'Page.downloadWillBegin', download);
  emit(popup, 'Page.downloadProgress', { guid: download.guid, state: 'inProgress', receivedBytes: 5, totalBytes: 10 });
  emit(unrelated, 'Page.downloadProgress', { guid: download.guid, state: 'canceled' });
  assert.equal(controller.downloadDetail(), 'inProgress report.pdf https://popup.example/report');
  assert.equal(controller.downloads[0].received, 5);

  emit(popup, 'Page.downloadProgress', { guid: download.guid, state: 'completed', receivedBytes: 10, totalBytes: 10 });
  detach(popup);
  emit(popup, 'Page.downloadProgress', { guid: download.guid, state: 'canceled' });
  assert.equal(controller.downloadDetail(), 'completed report.pdf https://popup.example/report');
  assert.equal(controller.downloads[0].received, 10);
});

test('MCP rejects a popup that navigates outside its host scope while attaching', async (t) => {
  const previousChrome = globalThis.chrome;
  const detached = [];
  const removed = [];
  const controller = new CdpController();
  const tabsById = new Map([
    [2, { url: 'https://outside.example/phish' }],
    [3, { url: 'https://outside.example/phish' }],
    [4, { url: 'about:blank', pendingUrl: 'https://outside.example/phish' }],
    [5, { url: 'https://allowed.example/start', pendingUrl: 'https://outside.example/phish' }],
    [6, { url: 'https://allowed.example.evil.com/phish' }],
    [7, { url: 'https://allowed.example@evil.example/phish' }],
  ]);
  globalThis.chrome = {
    runtime: {},
    debugger: {
      attach: async () => {},
      detach: async ({ tabId }) => { detached.push(tabId); },
      sendCommand: (_target, _method, _params, callback) => callback({}),
    },
    tabs: {
      get: async (tabId) => tabsById.get(tabId),
      remove: async (tabId) => { removed.push(tabId); },
    },
  };
  t.after(async () => {
    await controller.endSession();
    globalThis.chrome = previousChrome;
  });
  await controller.beginSession(1);
  controller.session.mcpNavigation = { hosts: ['allowed.example'], owners: new Map(), blocked: 0 };
  for (const [id, initialUrl] of [
    [2, ''],
    [3, 'about:blank'],
    [4, 'about:blank'],
    [5, 'https://allowed.example/start'],
    [6, 'about:blank'],
    [7, 'about:blank'],
  ]) {
    if (initialUrl) controller.popupTabUrls.set(id, initialUrl);
    await controller.attachPopupTab(id, 1, controller.session);
    assert.equal(controller.popupTabs.has(id), false);
    assert.equal(controller.attachedPopupTabs.has(id), false);
    assert.equal(controller.popupTabUrls.has(id), false);
  }
  assert.deepEqual(removed, [2, 3, 4, 5, 6, 7]);
  assert.deepEqual(detached, [2, 3, 4, 5, 6, 7]);
  assert.equal(controller.session.mcpNavigation.blocked, 6);
  assert.equal(controller.session.mcpNavigation.owners.size, 0);
});

test('MCP popup attach stops if tracking ends while Fetch.enable is pending', async (t) => {
  const previousChrome = globalThis.chrome;
  const detached = [];
  const removed = [];
  const controller = new CdpController();
  globalThis.chrome = {
    runtime: {},
    debugger: {
      attach: async () => {},
      detach: async ({ tabId }) => { detached.push(tabId); },
      sendCommand: (_target, _method, _params, callback) => callback({}),
    },
    tabs: {
      get: async () => { throw new Error('unexpected tab lookup'); },
      remove: async (tabId) => { removed.push(tabId); },
    },
  };
  t.after(async () => {
    await controller.endSession();
    globalThis.chrome = previousChrome;
  });
  await controller.beginSession(1);
  controller.session.mcpNavigation = { hosts: ['allowed.example'], owners: new Map(), blocked: 0 };
  const sendCommand = controller.sendCommand.bind(controller);
  controller.sendCommand = async (target, method, ...rest) => {
    if (method === 'Fetch.enable' && target.tabId !== 1) {
      controller.forgetPopupTab(target.tabId);
      if (target.tabId === 8) throw new Error('fetch enable failed');
    }
    return sendCommand(target, method, ...rest);
  };
  await controller.attachPopupTab(8, 1, controller.session);
  await controller.attachPopupTab(9, 1, controller.session);
  assert.deepEqual(detached, [8, 9]);
  assert.deepEqual(removed, []);
  assert.equal(controller.session.mcpNavigation.blocked, 0);
});

test('MCP popup attach rejects the popup when initial URL is disallowed or Fetch.enable or tabs.get fails', async (t) => {
  const previousChrome = globalThis.chrome;
  const detached = [];
  const removed = [];
  const controller = new CdpController();
  globalThis.chrome = {
    runtime: {},
    debugger: {
      attach: async () => {},
      detach: async ({ tabId }) => { detached.push(tabId); },
      sendCommand: (_target, _method, _params, callback) => callback({}),
    },
    tabs: {
      get: async (tabId) => {
        if (tabId === 9) throw new Error('tab lookup failed');
        return { url: 'https://allowed.example/popup' };
      },
      remove: async (tabId) => { removed.push(tabId); },
    },
  };
  t.after(async () => {
    await controller.endSession();
    globalThis.chrome = previousChrome;
  });
  await controller.beginSession(1);
  controller.session.mcpNavigation = { hosts: ['allowed.example'], owners: new Map(), blocked: 0 };
  const origSend = controller.sendCommand.bind(controller);
  const fetchEnabled = [];
  controller.sendCommand = async (target, method, ...rest) => {
    if (method === 'Fetch.enable') {
      fetchEnabled.push(target.tabId);
      if (target.tabId === 8) throw new Error('fetch enable failed');
    }
    return origSend(target, method, ...rest);
  };
  await controller.attachPopupTab(8, 1, controller.session);
  await controller.attachPopupTab(9, 1, controller.session);
  controller.popupTabUrls.set(10, 'https://outside.example/phish');
  await controller.attachPopupTab(10, 1, controller.session);
  delete chrome.tabs.get;
  await controller.attachPopupTab(11, 1, controller.session);
  assert.deepEqual(fetchEnabled, [8, 9, 11]);
  assert.deepEqual(removed, [8, 9, 10, 11]);
  assert.deepEqual(detached, [8, 9, 10, 11]);
  assert.equal(controller.session.mcpNavigation.blocked, 4);
  assert.equal(controller.session.mcpNavigation.owners.size, 0);
  assert.equal(controller.popupTabs.size, 0);
  assert.equal(controller.attachedPopupTabs.size, 0);
});

test('MCP popup attach detaches when popup tracking is dropped during tabs.get', async (t) => {
  const previousChrome = globalThis.chrome;
  const detached = [];
  const controller = new CdpController();
  globalThis.chrome = {
    runtime: {},
    debugger: {
      attach: async () => {},
      detach: async ({ tabId }) => { detached.push(tabId); },
      sendCommand: (_target, _method, _params, callback) => callback({}),
    },
    tabs: {
      get: async (tabId) => {
        controller.forgetPopupTab(tabId);
        return { url: 'https://allowed.example/popup' };
      },
      remove: async () => {},
    },
  };
  t.after(async () => {
    await controller.endSession();
    globalThis.chrome = previousChrome;
  });
  await controller.beginSession(1);
  controller.session.mcpNavigation = { hosts: ['allowed.example'], owners: new Map(), blocked: 0 };
  await controller.attachPopupTab(5, 1, controller.session);
  assert.deepEqual(detached, [5]);
  assert.equal(controller.popupTabs.has(5), false);
  assert.equal(controller.attachedPopupTabs.has(5), false);
});

test('MCP activation clears unmatched popup notifications at the end of the action', async (t) => {
  const previousChrome = globalThis.chrome;
  const removed = [];
  let emit;
  let created;
  const controller = new CdpController();
  globalThis.chrome = {
    runtime: {},
    debugger: {
      attach: async () => {},
      detach: async () => {},
      onEvent: { addListener: (listener) => { emit = listener; }, removeListener() {} },
      sendCommand: (_target, method, _params, callback) => {
        if (method === 'Page.getFrameTree') callback({ frameTree: { frame: { id: 'main' } } });
        else if (method === 'Page.createIsolatedWorld') callback({ executionContextId: 1 });
        else callback({});
      },
    },
    tabs: {
      get: async () => ({ url: 'https://allowed.example/popup' }),
      remove: async (tabId) => { removed.push(tabId); },
      onCreated: { addListener: (listener) => { created = listener; }, removeListener() {} },
    },
  };
  t.after(async () => {
    await controller.endSession();
    globalThis.chrome = previousChrome;
  });
  await controller.beginSession(1);
  controller.evaluate = async () => true;
  const result = await controller.withMcpActivationPolicy(1, ['allowed.example'], () => {
    created({ id: 10, openerTabId: 1, url: 'https://allowed.example/blocked' });
    emit({ tabId: 1 }, 'Page.windowOpen', { url: 'https://allowed.example/blocked' });
    return { ok: true };
  });
  assert.deepEqual(result, { ok: false, reason: 'mcp_host_not_allowed' });
  assert.equal(controller.session.mcpNavigation.pendingBlockedPopups, 0);
  await assert.rejects(controller.withMcpActivationPolicy(1, ['allowed.example'], () => {
    emit({ tabId: 1 }, 'Page.windowOpen', { url: 'https://allowed.example/blocked' });
    throw new Error('activation failed');
  }), /activation failed/);
  assert.equal(controller.session.mcpNavigation.pendingBlockedPopups, 0);
  let attached;
  const attachPopupTab = controller.attachPopupTab.bind(controller);
  controller.attachPopupTab = (...args) => { attached = attachPopupTab(...args); return attached; };
  created({ id: 11, openerTabId: 1, url: 'https://allowed.example/popup' });
  await attached;
  assert.deepEqual(removed, [10]);
  assert.equal(controller.attachedPopupTabs.has(11), true);
});

test('MCP activation keeps pendingBlockedPopups until STOP guard cleanup finishes', async (t) => {
  const previousChrome = globalThis.chrome;
  const removed = [];
  let emit;
  let created;
  let notifyStopGuardStarted;
  let releaseStopGuard;
  const stopGuardStarted = new Promise((resolve) => { notifyStopGuardStarted = resolve; });
  const stopGuardReleased = new Promise((resolve) => { releaseStopGuard = resolve; });
  const controller = new CdpController();
  globalThis.chrome = {
    runtime: {},
    debugger: {
      attach: async () => {},
      detach: async () => {},
      onEvent: { addListener: (listener) => { emit = listener; }, removeListener() {} },
      sendCommand: (_target, method, _params, callback) => {
        if (method === 'Page.getFrameTree') callback({ frameTree: { frame: { id: 'main' } } });
        else if (method === 'Page.createIsolatedWorld') callback({ executionContextId: 1 });
        else callback({});
      },
    },
    tabs: {
      get: async () => ({ url: 'https://allowed.example/popup' }),
      remove: async (tabId) => { removed.push(tabId); },
      onCreated: { addListener: (listener) => { created = listener; }, removeListener() {} },
    },
  };
  t.after(async () => {
    releaseStopGuard();
    await controller.endSession();
    globalThis.chrome = previousChrome;
  });
  await controller.beginSession(1);
  controller.evaluate = async () => true;
  const origSend = controller.sendCommand.bind(controller);
  controller.sendCommand = async (target, method, params, ...rest) => {
    if (method === 'Runtime.evaluate') {
      notifyStopGuardStarted();
      await stopGuardReleased;
      return { result: { value: false } };
    }
    return origSend(target, method, params, ...rest);
  };
  const running = controller.withMcpActivationPolicy(1, ['allowed.example'], () => {
    emit({ tabId: 1 }, 'Page.windowOpen', { url: 'https://allowed.example/blocked' });
    return { ok: true };
  });
  await stopGuardStarted;
  assert.equal(controller.session.mcpNavigation.pendingBlockedPopups, 1);
  created({ id: 12, openerTabId: 1, url: 'https://allowed.example/late-popup' });
  assert.equal(controller.session.mcpNavigation.pendingBlockedPopups, 0);
  releaseStopGuard();
  const result = await running;
  assert.deepEqual(result, { ok: false, reason: 'mcp_host_not_allowed' });
  assert.equal(controller.session.mcpNavigation.pendingBlockedPopups, 0);
  assert.deepEqual(removed, [12]);
  assert.equal(controller.attachedPopupTabs.has(12), false);
});

test('session network, WebSocket, download and popup dialog results redact secrets before truncation', async (t) => {
  let emit;
  const previousChrome = globalThis.chrome;
  globalThis.chrome = {
    runtime: {},
    debugger: {
      attach: async () => {},
      detach: async () => {},
      sendCommand: (_target, method, _params, callback) => {
        if (method !== 'Runtime.evaluate') callback({});
      },
      onEvent: { addListener: (listener) => { emit = listener; }, removeListener() {} },
      onDetach: { addListener() {}, removeListener() {} },
    },
  };
  const controller = new CdpController();
  t.after(async () => {
    await controller.endSession();
    globalThis.chrome = previousChrome;
  });
  const registered = 'vault-route-value-not-for-the-model-12345';
  controller.secretVault = createSecretVault([{ name: 'route', value: registered }]);
  await controller.beginSession(1);
  await controller.attachPopupTab(2, 1, controller.session);

  const paths = ['https://example.test/request/', 'https://example.test/response/',
    'wss://example.test/socket/', 'https://example.test/download/', 'https://popup.test/dialog/']
    .map((prefix) => {
      const path = `${prefix.padEnd(149, 'x')}/`;
      return { raw: `${path}${registered}/end?status=private`, safe: `${path}{{secret:route}}/end` };
    });
  const [request, response, socket, download, dialog] = paths;
  const { target } = controller.session;
  emit(target, 'Network.requestWillBeSent', {
    requestId: 'request', type: 'Fetch', request: { method: 'GET', url: request.raw },
  });
  emit(target, 'Network.responseReceived', {
    requestId: 'response', type: 'XHR', response: { status: 204, url: response.raw },
  });
  emit(target, 'Network.webSocketCreated', { requestId: 'ws', url: socket.raw });
  emit(target, 'Network.webSocketHandshakeResponseReceived', { requestId: 'ws', response: { status: 101 } });
  emit(target, 'Page.downloadWillBegin', { guid: 'download', url: download.raw, suggestedFilename: 'report.txt' });

  assert.equal(controller.networkDetail(), `GET ${request.safe}\n204 ${response.safe}\nWS 101 ${socket.safe}`);
  assert.equal(controller.downloadDetail(), `inProgress report.txt ${download.safe}`);

  const sensitive = [
    ['Bearer ', 'AbCdEfGh1234567890'],
    ['', 'sk-AbCdEfGh1234567890'],
    ['', 'eyJAbCdEfGh1234.eyJAbCdEfGh5678.Signature1234'],
    ['', '4111 1111 1111 1111'],
    ['client_secret: ', 'privateValue123'],
  ];
  const revealed = sensitive.map(([label, value]) => `${label}${value}`).join('\n');
  const masked = sensitive.map(([label, value]) => `${label}(filled, ${value.length} chars)`).join('\n');
  const prefix = `Session verification\n${revealed}\n`.padEnd(DIALOG_MESSAGE_CAP - 8, '.');
  const message = `${prefix}${registered}${'.'.repeat(100)}`;
  const checkMessage = (value) => {
    assert.ok(value.includes(`Session verification\n${masked}\n`));
    assert.match(value, /\[truncated: showing/);
    assert.ok(!value.includes(registered.slice(0, 8)));
  };

  const pending = controller.sendCommand(target, 'Runtime.evaluate');
  emit({ tabId: 2 }, 'Page.javascriptDialogOpening', { type: 'alert', message, url: dialog.raw });
  await assert.rejects(pending, (error) => {
    const outcome = controller.dialogOutcome(error);
    checkMessage(error.message);
    checkMessage(outcome.detail);
    assert.equal(outcome.url, dialog.safe);
    return true;
  });
  const blocked = await controller.withSession(1, (sessionTarget) => controller.sendCommand(sessionTarget, 'Runtime.evaluate'));
  assert.equal(blocked.reason, 'dialog_open');
  checkMessage(blocked.detail);
  assert.equal(blocked.url, dialog.safe);

  const observed = controller.blockingDialogFields(target);
  checkMessage(observed.dialogMessage);
  assert.equal(observed.blockingDialog.url, dialog.safe);

  controller.pendingDialog = { tabId: 2, type: 'alert', message, url: dialog.raw };
  const observedRawDialog = controller.blockingDialogFields(target);
  checkMessage(observedRawDialog.dialogMessage);
  assert.equal(observedRawDialog.blockingDialog.url, dialog.safe);
});

test('unattributed OOPIF WebSockets remain in ordinary logs but not MCP observations', async (t) => {
  const previousChrome = globalThis.chrome;
  const eventListeners = new Set();
  globalThis.chrome = {
    runtime: {},
    debugger: {
      attach: async () => {},
      detach: async () => {},
      sendCommand: (_target, _method, _params, callback) => callback({}),
      onEvent: {
        addListener: (listener) => eventListeners.add(listener),
        removeListener: (listener) => eventListeners.delete(listener),
      },
      onDetach: { addListener() {}, removeListener() {} },
    },
  };
  const controller = new CdpController();
  t.after(async () => {
    await controller.endSession();
    globalThis.chrome = previousChrome;
  });
  await controller.beginSession(1);
  const emit = (source, method, params) => {
    for (const listener of eventListeners) listener(source, method, params);
  };
  controller.cachedSnapshot = { url: 'https://example.com/start' };
  emit({ tabId: 1 }, 'Target.attachedToTarget', {
    sessionId: 'child-session',
    targetInfo: { targetId: 'child-frame', type: 'iframe', url: 'https://example.com/frame' },
  });
  emit({ tabId: 1, sessionId: 'child-session' }, 'Page.frameNavigated', {
    frame: { id: 'child-frame', url: 'https://outside.test/private' },
  });
  emit({ tabId: 1, sessionId: 'child-session' }, 'Network.webSocketCreated', {
    requestId: 'disallowed-socket',
    url: 'wss://outside.test/private',
  });
  emit({ tabId: 1 }, 'Target.attachedToTarget', {
    sessionId: 'unknown-session',
    targetInfo: { targetId: 'unknown-frame', type: 'iframe', url: '' },
  });
  emit({ tabId: 1, sessionId: 'unknown-session' }, 'Network.webSocketCreated', {
    requestId: 'unknown-socket',
    url: 'wss://outside.test/unknown',
  });

  assert.match(controller.networkDetail(), /wss:\/\/outside\.test\/private/);
  assert.match(controller.networkDetail(), /wss:\/\/outside\.test\/unknown/);
  assert.ok(controller.networkLogs.every((row) => !row.sourceOrigin));
  const loop = new AgentLoop({ cdpController: controller });
  Object.assign(loop, { mcpAllowedHosts: ['example.com'] });
  const snapshot = { networkLogs: controller.networkLogs };
  loop.filterMcpSnapshotLogs(snapshot);
  assert.deepEqual(snapshot.networkLogs, []);
});

test('the initial document URL does not establish the source of main-session WebSocket events', async (t) => {
  const previousChrome = globalThis.chrome;
  const eventListeners = new Set();
  globalThis.chrome = {
    runtime: {},
    debugger: {
      attach: async () => {},
      detach: async () => {},
      sendCommand: (_target, method, _params, callback) => callback(
        method === 'Page.getFrameTree'
          ? { frameTree: { frame: { id: 'main-frame', url: 'https://example.com/start' } } }
          : {},
      ),
      onEvent: {
        addListener: (listener) => eventListeners.add(listener),
        removeListener: (listener) => eventListeners.delete(listener),
      },
      onDetach: { addListener() {}, removeListener() {} },
    },
  };
  const controller = new CdpController();
  t.after(async () => {
    await controller.endSession();
    globalThis.chrome = previousChrome;
  });
  await controller.beginSession(1);
  assert.equal(controller.cachedSnapshot, null);
  const emit = (method, params) => {
    for (const listener of eventListeners) listener({ tabId: 1 }, method, params);
  };
  emit('Network.webSocketCreated', { requestId: 'created', url: 'wss://example.com/socket' });
  emit('Network.webSocketHandshakeResponseReceived', { requestId: 'created', response: { status: 101 } });
  emit('Network.webSocketWillSendHandshakeRequest', { requestId: 'handshake' });

  const loop = new AgentLoop({ cdpController: controller });
  Object.assign(loop, { mcpAllowedHosts: ['example.com'] });
  const snapshot = { networkLogs: controller.networkLogs };
  loop.filterMcpSnapshotLogs(snapshot);

  assert.match(controller.networkDetail(), /WS 101 wss:\/\/example\.com\/socket$/);
  assert.doesNotMatch(controller.networkDetail(), /\(closed\)/);
  emit('Network.webSocketClosed', { requestId: 'created' });
  assert.match(controller.networkDetail(), /WS 101 wss:\/\/example\.com\/socket \(closed\)/);
  assert.ok(controller.networkLogs.every((row) => !row.sourceOrigin));
  assert.deepEqual(snapshot.networkLogs, []);
});

test('focused document and Enter destination resolve through the focused cross-origin OOPIF', async () => {
  const controller = new CdpController();
  const target = { tabId: 1 };
  const childSession = { sessionId: 'oopif-session', type: 'iframe', frameId: 'child-frame' };
  const calls = [];
  controller.withSession = async (_tabId, work) => work(target);
  controller.frameSessionsFor = () => new Map([[childSession.sessionId, childSession]]);
  controller.scopeFor = async (scopedTarget) => ({
    target: scopedTarget,
    contextId: scopedTarget.sessionId ? 2 : 1,
  });
  controller.evaluate = async (scopedTarget) => scopedTarget.sessionId
    ? { url: 'https://pay.example/checkout', origin: 'https://pay.example' }
    : { url: 'https://example.com/start', origin: 'https://example.com' };
  controller.sendCommand = async (scopedTarget, method, params = {}) => {
    calls.push({ scopedTarget, method, params });
    if (method === 'Page.getFrameTree') {
      return scopedTarget.sessionId
        ? { frameTree: { frame: { id: 'child-frame', url: 'https://pay.example/checkout' } } }
        : {
          frameTree: {
            frame: { id: 'main-frame', url: 'https://example.com/start' },
            childFrames: [{ frame: { id: 'child-frame', parentId: 'main-frame', url: 'https://pay.example/checkout' } }],
          },
        };
    }
    if (method === 'Runtime.evaluate') {
      return { result: { objectId: scopedTarget.sessionId ? 'focused-button' : 'focused-iframe' } };
    }
    if (method === 'DOM.describeNode') {
      return {
        node: scopedTarget.sessionId
          ? { nodeName: 'BUTTON', backendNodeId: 22 }
          : { nodeName: 'IFRAME', backendNodeId: 11 },
      };
    }
    if (method === 'DOM.getFrameOwner') return { backendNodeId: 11 };
    if (method === 'Runtime.callFunctionOn') return { result: { value: 'https://pay.example/submit' } };
    return {};
  };

  assert.deepEqual(await controller.focusedDocumentSource(1), {
    url: 'https://pay.example/checkout',
    origin: 'https://pay.example',
    frameId: 'child-frame',
    sessionId: 'oopif-session',
  });
  assert.equal(await controller.focusedKeyDestination(1, { key: 'Enter' }), 'https://pay.example/submit');
  assert.ok(calls.some(({ scopedTarget }) => scopedTarget.sessionId === 'oopif-session'));
});

test('verifyScopedInputFocus checks cross-origin focus through a temporary OOPIF session', async (t) => {
  const controller = new CdpController();
  const rootTarget = { tabId: 1 };
  const frame = { id: 'payment-frame', parentId: 'main-frame' };
  const session = { sessionId: 'payment-session', frameId: frame.id, type: 'iframe' };
  const target = { tabId: rootTarget.tabId, sessionId: session.sessionId };
  controller.temporaryFrameSessions.set(rootTarget, { children: new Map([[session.sessionId, session]]) });
  controller.scopeFor = async (scopedTarget) => ({ target: scopedTarget, contextId: scopedTarget.sessionId ? 2 : 1 });
  const document = { defaultView: { parent: {}, frameElement: null }, querySelector: () => input };
  const host = { ownerDocument: document, getRootNode: () => document, shadowRoot: null };
  const closedRoot = { mode: 'closed', host };
  let inputRoot = document;
  const input = { ownerDocument: document, getRootNode: () => inputRoot };
  const nodes = new Map([[input, 'input'], [host, 'host']]);
  const innerFrame = { getRootNode: () => closedRoot };
  const innerDocument = { defaultView: { parent: document.defaultView, frameElement: innerFrame } };
  const innerInput = { ownerDocument: innerDocument, getRootNode: () => innerDocument };
  innerDocument.querySelector = () => innerInput;
  nodes.set(innerInput, 'innerInput');
  const runFocusScript = (expression, contextId) =>
    runInNewContext(expression, { document: contextId === 4 ? innerDocument : document });
  controller.evaluate = async (_target, expression, { contextId }) => contextId === 3 || contextId === 4
    ? runFocusScript(expression, contextId)
    : { url: 'https://pay.example/checkout', origin: 'https://pay.example' };
  controller.sendCommand = async (scopedTarget, method, params) => {
    const inChild = scopedTarget.sessionId === session.sessionId;
    if (method === 'Page.getFrameTree') {
      return { frameTree: inChild ? { frame } : { frame: { id: 'main-frame' }, childFrames: [{ frame }] } };
    }
    if (method === 'DOM.getFrameOwner') return { backendNodeId: 11 };
    if (method === 'Runtime.evaluate') {
      if (inChild) {
        const value = runFocusScript(params.expression, params.contextId);
        const objectId = nodes.get(value);
        return { result: objectId ? { subtype: 'node', objectId } : { type: 'object', objectId: 'result' } };
      }
      return { result: { objectId: 'iframe' } };
    }
    if (method === 'DOM.describeNode') {
      const nodesById = {
        iframe: { nodeName: 'IFRAME', backendNodeId: 11 },
        input: { nodeName: 'INPUT', backendNodeId: 22 },
        host: { nodeName: 'DIV', backendNodeId: 33 },
        innerInput: { nodeName: 'INPUT', backendNodeId: 44 },
      };
      return { node: nodesById[params.objectId] };
    }
    if (method !== 'Runtime.releaseObjectGroup') assert.fail(`Unexpected CDP command: ${method}`);
  };

  const verify = (contextId = 3) => controller.verifyScopedInputFocus(rootTarget, { target, contextId }, {}, 1);
  await t.test('accepts an input focused directly in the document', async () => {
    document.activeElement = input;
    assert.deepEqual(await verify(), { ok: true });
  });
  await t.test('accepts an input focused inside a closed root', async () => {
    inputRoot = closedRoot;
    document.activeElement = host;
    closedRoot.activeElement = input;
    assert.deepEqual(await verify(), { ok: true });
  });
  await t.test('rejects focus on another input in the same closed root', async () => {
    inputRoot = closedRoot;
    document.activeElement = host;
    closedRoot.activeElement = {};
    assert.equal((await verify()).reason, 'input_focus_changed');
  });
  await t.test('accepts focus in a same-origin iframe inside a closed root', async () => {
    document.activeElement = host;
    closedRoot.activeElement = innerFrame;
    innerDocument.activeElement = innerInput;
    assert.deepEqual(await verify(4), { ok: true });
  });
});

test('focusedKeyTarget reads source and activation destination in one focus lookup', async () => {
  const controller = new CdpController();
  let focusReads = 0;
  controller.withSession = (_tabId, run) => run({ tabId: 1 });
  controller.focusedElementScope = async (target) => {
    focusReads += 1;
    return {
      target,
      contextId: 7,
      objectId: 'focused-button',
      objectGroup: 'focus',
      node: {},
      frameId: 'payment-frame',
      source: { url: 'https://pay.example/checkout', origin: 'https://pay.example' },
    };
  };
  controller.sendCommand = async (_target, method) => method === 'Runtime.callFunctionOn'
    ? { result: { value: 'https://pay.example/submit' } }
    : {};

  const focused = await controller.focusedKeyTarget(1, { key: 'Enter' });

  assert.deepEqual(focused, {
    source: {
      url: 'https://pay.example/checkout',
      origin: 'https://pay.example',
      frameId: 'payment-frame',
    },
    destination: 'https://pay.example/submit',
  });
  assert.equal(focusReads, 1);
});

test('pressKey dispatches through the validated OOPIF session', async () => {
  const controller = new CdpController();
  const calls = [];
  controller.withSession = (_tabId, run) => run({ tabId: 1 });
  controller.sendCommand = async (target, method, params) => {
    calls.push({ target, method, params });
    return {};
  };

  const result = await controller.pressKey(1, {
    key: 'Enter',
    beforeInput: async () => ({ ok: true, sessionId: 'payment-session' }),
  });

  assert.equal(result.ok, true);
  assert.ok(calls.length > 0);
  assert.ok(calls.every(({ target }) => target.sessionId === 'payment-session'));
});

test('external debugger detach notifies the panel once after clearing the session', async (t) => {
  const previousChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = previousChrome; });
  const detachListeners = new Set();
  globalThis.chrome = {
    runtime: {},
    debugger: {
      attach: async () => {},
      sendCommand: (_target, _method, _params, cb) => cb({}),
      onDetach: {
        addListener: (listener) => detachListeners.add(listener),
        removeListener: (listener) => detachListeners.delete(listener),
      },
    },
  };

  const tabId = 1;
  const controller = new CdpController();
  const changes = [];
  controller.onSessionChange = (id, attached) => {
    if (!attached) assert.equal(controller.session, null);
    changes.push([id, attached]);
  };
  await controller.beginSession(tabId);

  for (const listener of detachListeners) {
    listener({ tabId }, 'canceled_by_user');
  }
  assert.deepEqual(changes, [[tabId, true], [tabId, false]]);
  await controller.endSession();

  assert.deepEqual(changes, [[tabId, true], [tabId, false]]);
});

test('Inspector.targetCrashed rejects pending and subsequent commands without waiting for timeout', async (t) => {
  const previousChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = previousChrome; });
  const eventListeners = new Set();
  const pendingCallbacks = [];
  let commandCalls = 0;
  globalThis.chrome = {
    runtime: {},
    debugger: {
      attach: async () => {},
      detach: async () => {},
      sendCommand: (_target, method, _params, cb) => {
        commandCalls += 1;
        if (method === 'Runtime.evaluate') {
          pendingCallbacks.push(cb);
          return;
        }
        cb({ result: { value: 'ok' } });
      },
      onEvent: {
        addListener: (listener) => eventListeners.add(listener),
        removeListener: (listener) => eventListeners.delete(listener),
      },
      onDetach: { addListener() {}, removeListener() {} },
    },
  };

  const tabId = 1;
  const controller = new CdpController();
  controller.commandTimeoutMs = 5000;
  await controller.beginSession(tabId);

  const startedAt = Date.now();
  const inflight = controller.evaluate({ tabId }, 'location.href');

  for (const listener of eventListeners) {
    listener({ tabId, sessionId: 'child-oopif' }, 'Inspector.targetCrashed', {});
  }
  const afterChildCrash = controller.evaluate({ tabId }, '1 + 1');
  const childCrashEvalCb = pendingCallbacks.pop();
  assert.ok(childCrashEvalCb);
  childCrashEvalCb({ result: { value: 2 } });
  assert.equal(await afterChildCrash, 2);

  for (const listener of eventListeners) {
    listener({ tabId }, 'Inspector.targetCrashed', { status: 'crashed', errorCode: 11 });
  }

  await assert.rejects(inflight, (err) => {
    assert.match(err.message, /탭 렌더러 충돌/);
    assert.doesNotMatch(err.message, /응답 시간 초과/);
    return true;
  });
  assert.ok(Date.now() - startedAt < 1000);

  const callsBeforeSubsequent = commandCalls;
  await assert.rejects(
    controller.evaluate({ tabId }, '1 + 1'),
    /탭 렌더러 충돌/,
  );
  assert.equal(commandCalls, callsBeforeSubsequent);

  for (const listener of eventListeners) {
    listener({ tabId }, 'Inspector.targetReloadedAfterCrash', {});
  }

  const evalPromise = controller.evaluate({ tabId }, '1 + 1');
  const cb = pendingCallbacks.pop();
  assert.ok(cb);
  cb({ result: { value: 2 } });
  assert.equal(await evalPromise, 2);

  await controller.endSession();
});

test('Inspector.targetCrashed on child OOPIF session rejects only that child session commands', async (t) => {
  const previousChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = previousChrome; });
  const eventListeners = new Set();
  const pendingBySession = new Map();
  globalThis.chrome = {
    runtime: {},
    debugger: {
      attach: async () => {},
      detach: async () => {},
      sendCommand: (target, method, _params, cb) => {
        if (method === 'Runtime.evaluate') {
          const key = target.sessionId || '';
          const queue = pendingBySession.get(key) || [];
          queue.push(cb);
          pendingBySession.set(key, queue);
          return;
        }
        cb({ result: { value: 'ok' } });
      },
      onEvent: {
        addListener: (listener) => eventListeners.add(listener),
        removeListener: (listener) => eventListeners.delete(listener),
      },
      onDetach: { addListener() {}, removeListener() {} },
    },
  };

  const tabId = 1;
  const controller = new CdpController();
  controller.commandTimeoutMs = 5000;
  await controller.beginSession(tabId);

  const startedAt = Date.now();
  const mainPending = controller.evaluate({ tabId }, 'main');
  const crashedChildPending = controller.evaluate({ tabId, sessionId: 'child-oopif' }, 'crashed');
  const otherChildPending = controller.evaluate({ tabId, sessionId: 'child-other' }, 'other');

  for (const listener of eventListeners) {
    listener({ tabId, sessionId: 'child-oopif' }, 'Inspector.targetCrashed', { status: 'crashed' });
  }

  await assert.rejects(crashedChildPending, (err) => {
    assert.match(err.message, /탭 렌더러 충돌/);
    assert.doesNotMatch(err.message, /응답 시간 초과/);
    return true;
  });
  assert.ok(Date.now() - startedAt < 1000);

  pendingBySession.get('')?.shift()?.({ result: { value: 'main-ok' } });
  pendingBySession.get('child-other')?.shift()?.({ result: { value: 'other-ok' } });
  assert.equal(await mainPending, 'main-ok');
  assert.equal(await otherChildPending, 'other-ok');

  const subsequentMain = controller.evaluate({ tabId }, 'after');
  pendingBySession.get('')?.shift()?.({ result: { value: 'after-ok' } });
  assert.equal(await subsequentMain, 'after-ok');

  for (const listener of eventListeners) {
    listener({ tabId }, 'Page.javascriptDialogOpening', { type: 'alert', message: 'main' });
    listener({ tabId, sessionId: 'child-other' }, 'Page.javascriptDialogOpening', { type: 'alert', message: 'other' });
    listener({ tabId, sessionId: 'child-oopif' }, 'Page.javascriptDialogOpening', { type: 'alert', message: 'crashed' });
    assert.equal(controller.pendingDialog.message, 'crashed');
    listener({ tabId, sessionId: 'child-oopif' }, 'Inspector.targetCrashed', { status: 'crashed' });
    assert.equal(controller.pendingDialog.message, 'other');
    listener({ tabId, sessionId: 'child-other' }, 'Page.javascriptDialogClosed', {});
    assert.equal(controller.pendingDialog.message, 'main');
    listener({ tabId }, 'Page.javascriptDialogClosed', {});
    assert.equal(controller.pendingDialog, null);
  }

  await controller.endSession();
});

test('attach rejected by another debugger is not recorded as an attached session', async (t) => {
  const previousChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = previousChrome; });
  globalThis.chrome = {
    debugger: {
      attach: async () => {
        throw new Error('Another debugger is already attached to the tab with id: 1.');
      },
    },
  };

  const controller = new CdpController();
  const changes = [];
  controller.onSessionChange = (id, attached) => changes.push([id, attached]);

  await assert.rejects(controller.beginSession(1), (err) => {
    assert.match(err.message, /Another debugger is already attached/);
    assert.match(err.message, /다른 확장이나 도구가 이 탭을 제어하고 있어/);
    return true;
  });
  assert.equal(controller.session, null);
  assert.deepEqual(changes, []);
});

test('saved PDFs and files redact the tab URL before truncation', async (t) => {
  const registered = 'vault-route-value-not-for-the-model-12345';
  const prefix = `${'https://example.test/report/'.padEnd(149, 'x')}/`;
  const rawURL = `${prefix}${registered}/end?status=private`;
  const safeURL = `${prefix}{{secret:route}}/end`;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const previousChrome = globalThis.chrome;
  const previousDocument = globalThis.document;
  globalThis.chrome = {
    runtime: {},
    tabs: { get: async () => ({ url: rawURL, title: 'Report' }) },
    debugger: {
      sendCommand: (_target, method, _params, callback) => callback(
        method === 'Page.printToPDF' ? { stream: 'pdf' }
          : method === 'IO.read' ? { data: '%PDF-1.7\n', eof: true } : {},
      ),
    },
  };
  globalThis.document = {
    createElement: () => ({ click() {}, remove() {} }),
    body: { appendChild() {} },
  };
  t.after(() => {
    t.mock.timers.tick(10000);
    globalThis.chrome = previousChrome;
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  });

  const controller = new CdpController();
  const target = { tabId: 42 };
  controller.withSession = (_tabId, work) => work(target);
  controller.secretVault = createSecretVault([{ name: 'route', value: registered }]);

  const pdf = await controller.savePdf(target.tabId, { filename: 'report.pdf' });
  assert.equal(pdf.ok, true);
  assert.equal(pdf.downloadState, 'unconfirmed');
  assert.equal(pdf.detail, `unconfirmed report.pdf (1 page) ${safeURL}`);
  const md = await controller.saveDownload(target.tabId, { filename: 'report.md', content: '# Report', format: 'md' });
  assert.equal(md.ok, true);
  assert.equal(md.downloadState, 'unconfirmed');
  assert.equal(md.detail, `unconfirmed report.md ${safeURL}`);
  assert.equal(controller.downloadDetail(), `${pdf.detail}\n${md.detail}`);

  assert.equal(controller.downloads.length, 2);
  assert.match(controller.downloads[0].guid, /^pdf-\d+$/);
  assert.equal(controller.downloads[0].received, 0);
  assert.equal(controller.downloads[0].total, Buffer.byteLength('%PDF-1.7\n'));
  assert.match(controller.downloads[1].guid, /^download-\d+$/);
  assert.equal(controller.downloads[1].received, 0);
  assert.equal(controller.downloads[1].total, Buffer.byteLength('# Report'));
});

test('saved PDFs and files record empty URL without calling secretVault.redact', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const previousChrome = globalThis.chrome;
  const previousDocument = globalThis.document;
  globalThis.chrome = {
    runtime: {},
    tabs: { get: async () => ({ url: '', title: 'Blank' }) },
    debugger: {
      sendCommand: (_target, method, _params, callback) => callback(
        method === 'Page.printToPDF' ? { stream: 'pdf' }
          : method === 'IO.read' ? { data: '%PDF-1.7\n', eof: true }
            : method === 'Target.getTargetInfo' ? { targetInfo: { url: '', title: 'Blank' } } : {},
      ),
    },
  };
  globalThis.document = {
    createElement: () => ({ click() {}, remove() {} }),
    body: { appendChild() {} },
  };
  t.after(() => {
    t.mock.timers.tick(10000);
    globalThis.chrome = previousChrome;
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  });

  const controller = new CdpController();
  const target = { tabId: 42 };
  controller.withSession = (_tabId, work) => work(target);
  let redactCalls = 0;
  controller.secretVault = {
    redact(text) {
      redactCalls += 1;
      return text;
    },
  };

  const pdf = await controller.savePdf(target.tabId, { filename: 'blank.pdf' });
  assert.deepEqual(pdf, {
    ok: true,
    downloadState: 'unconfirmed',
    detail: 'unconfirmed blank.pdf (1 page)',
  });
  const md = await controller.saveDownload(target.tabId, { filename: 'blank.md', content: 'hello', format: 'md' });
  assert.deepEqual(md, {
    ok: true,
    downloadState: 'unconfirmed',
    detail: 'unconfirmed blank.md',
  });
  assert.equal(redactCalls, 0);
  assert.equal(controller.downloads.length, 2);
  assert.match(controller.downloads[0].guid, /^pdf-\d+$/);
  assert.equal(controller.downloads[0].url, '');
  assert.equal(controller.downloads[0].received, 0);
  assert.equal(controller.downloads[0].total, Buffer.byteLength('%PDF-1.7\n'));
  assert.match(controller.downloads[1].guid, /^download-\d+$/);
  assert.equal(controller.downloads[1].url, '');
  assert.equal(controller.downloads[1].received, 0);
  assert.equal(controller.downloads[1].total, Buffer.byteLength('hello'));
});

test('savePdf writes mixed binary chunks at the byte limit and closes an oversized stream', async (t) => {
  const parts = ['%PDF-1.7\n<< /Length 3 >>\nstream\n', '\x00\x80\xff', '\nendst', 'ream\n<< /Type /Pa', 'ges /Count 3 >>'];
  const expected = Buffer.from(parts.join(''), 'latin1');
  const controller = new CdpController();
  const target = { tabId: 42 };
  controller.withSession = (_tabId, work) => work(target);
  const closed = [];
  const blobs = [];
  const blobPartSizes = [];
  let reads = 0;
  controller.sendCommand = async (_target, method, params) => {
    switch (method) {
      case 'Page.printToPDF':
        reads = 0;
        return { stream: 'report' };
      case 'IO.read': {
        const index = reads++;
        const binary = index % 2 === 1;
        return {
          data: binary ? Buffer.from(parts[index], 'latin1').toString('base64') : parts[index],
          base64Encoded: binary,
          eof: reads === parts.length,
        };
      }
      case 'IO.close':
        closed.push(params.handle);
        return {};
      case 'Target.getTargetInfo':
        return { targetInfo: { url: 'https://example.test/' } };
      default:
        assert.fail(`Unexpected command: ${method}`);
    }
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(URL, 'createObjectURL', (blob) => {
    blobs.push(blob);
    return 'blob:report';
  });
  t.mock.method(URL, 'revokeObjectURL', () => {});
  const previousDocument = globalThis.document;
  const NativeBlob = globalThis.Blob;
  globalThis.Blob = class extends NativeBlob {
    constructor(blobParts, options) {
      super(blobParts, options);
      assert.ok(blobParts.every((part) => part instanceof Uint8Array));
      blobPartSizes.push(blobParts.map((part) => part.byteLength));
    }
  };
  globalThis.document = {
    createElement: () => ({ click() {}, remove() {} }),
    body: { appendChild() {} },
  };
  t.after(() => {
    t.mock.timers.tick(10000);
    globalThis.Blob = NativeBlob;
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  });

  const saved = await controller.savePdf(target.tabId, { filename: 'report.pdf', maxBytes: expected.length });
  assert.equal(saved.detail, 'unconfirmed report.pdf (3 pages) https://example.test/');
  assert.equal(blobs[0].type, 'application/pdf');
  assert.deepEqual(Buffer.from(await blobs[0].arrayBuffer()), expected);
  assert.deepEqual(blobPartSizes, [parts.map((part) => part.length)]);
  assert.deepEqual(closed, ['report']);

  assert.deepEqual(await controller.savePdf(target.tabId, { maxBytes: expected.length - 1 }), {
    ok: false, reason: 'size_limit_exceeded', downloadState: 'failed',
  });
  assert.deepEqual(closed, ['report', 'report']);
  assert.equal(blobs.length, 1);
});

test('savePdf closes a stream returned after the print command times out', async (t) => {
  const previousChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = previousChrome; });
  const controller = new CdpController();
  const target = { tabId: 42, sessionId: 'pdf-session' };
  controller.withSession = (_tabId, work) => work(target);
  controller.commandTimeoutMs = 1;
  const calls = [];
  let replyToPrint;
  globalThis.chrome = {
    runtime: {},
    debugger: {
      sendCommand: (commandTarget, method, params, cb) => {
        calls.push({ target: commandTarget, method, params });
        if (method === 'Page.printToPDF') replyToPrint = cb;
        else cb({});
      },
    },
  };

  assert.deepEqual(await controller.savePdf(target.tabId), {
    ok: false,
    reason: 'CDP 응답 시간 초과: Page.printToPDF',
    downloadState: 'failed',
  });
  replyToPrint({ stream: 'late-pdf-stream' });
  assert.deepEqual(calls, [
    { target, method: 'Page.printToPDF', params: { transferMode: 'ReturnAsStream' } },
    { target, method: 'IO.close', params: { handle: 'late-pdf-stream' } },
  ]);
});

test('savePdf returns before the print response on abort and closes the late stream', async (t) => {
  const previousChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = previousChrome; });
  const controller = new CdpController();
  const target = { tabId: 42, sessionId: 'pdf-session' };
  controller.withSession = (_tabId, work) => work(target);
  const calls = [];
  let replyToPrint;
  globalThis.chrome = {
    runtime: {},
    debugger: {
      sendCommand: (commandTarget, method, params, cb) => {
        calls.push({ target: commandTarget, method, params });
        if (method === 'Page.printToPDF') replyToPrint = cb;
        else cb({});
      },
    },
  };

  const abort = new AbortController();
  const result = controller.savePdf(target.tabId, { signal: abort.signal });
  assert.equal(typeof replyToPrint, 'function');
  abort.abort();
  try {
    await assert.rejects(Promise.race([
      result,
      new Promise((resolve) => setImmediate(resolve, 'still waiting for PDF')),
    ]), { message: 'CDP command aborted', isAborted: true });
  } finally {
    replyToPrint({ stream: 'late-pdf-stream' });
    await assert.rejects(result, { isAborted: true });
  }
  assert.deepEqual(calls, [
    { target, method: 'Page.printToPDF', params: { transferMode: 'ReturnAsStream' } },
    { target, method: 'IO.close', params: { handle: 'late-pdf-stream' } },
  ]);
});

test('savePdf returns on read abort without waiting for the stream close response', async (t) => {
  const previousChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = previousChrome; });
  const controller = new CdpController();
  const target = { tabId: 42, sessionId: 'pdf-session' };
  controller.withSession = (_tabId, work) => work(target);
  controller.commandTimeoutMs = 100;
  const abort = new AbortController();
  const closeRequests = [];
  globalThis.chrome = {
    runtime: {},
    debugger: {
      sendCommand: (commandTarget, method, params, cb) => {
        if (method === 'Page.printToPDF') cb({ stream: 'pdf-stream' });
        if (method === 'IO.read') abort.abort();
        if (method === 'IO.close') closeRequests.push({ target: commandTarget, params });
      },
    },
  };

  await assert.rejects(Promise.race([
    controller.savePdf(target.tabId, { signal: abort.signal }),
    new Promise((resolve) => setImmediate(resolve, 'still waiting for stream close')),
  ]), { message: 'CDP command aborted', isAborted: true });
  assert.deepEqual(closeRequests, [{ target, params: { handle: 'pdf-stream' } }]);
});

test('savePdf propagates abort while waiting for target info through the attached session', async (t) => {
  const previousChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = previousChrome; });
  const controller = new CdpController();
  const target = { tabId: 42 };
  controller.session = { target, tabId: target.tabId };
  const abort = new AbortController();
  const calls = [];
  let replyToInfo;
  globalThis.chrome = {
    runtime: {},
    debugger: {
      sendCommand: (_target, method, _params, cb) => {
        calls.push(method);
        if (method === 'Page.printToPDF') cb({ stream: 'pdf-stream' });
        else if (method === 'IO.read') cb({ data: '%PDF', eof: true });
        else if (method === 'Target.getTargetInfo') {
          replyToInfo = cb;
          abort.abort();
        } else cb({});
      },
    },
  };
  const result = controller.savePdf(target.tabId, { signal: abort.signal });
  await assert.rejects(Promise.race([
    result,
    new Promise((resolve) => setImmediate(resolve, 'still waiting for target info')),
  ]), { message: 'CDP command aborted', isAborted: true });
  replyToInfo({ targetInfo: { url: 'https://example.com/', title: 'Example' } });
  assert.deepEqual(calls, ['Page.printToPDF', 'IO.read', 'IO.close', 'Target.getTargetInfo']);
  assert.deepEqual(controller.downloads, []);
});

test('child-frame timeouts stop scheduling at the shared deadline and concurrency cap', async (t) => {
  const previousChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = previousChrome; });
  const frameCount = MAX_FRAME_CONCURRENCY * 2;
  const calls = [];
  const pendingWorlds = [];
  globalThis.chrome = {
    runtime: {},
    debugger: {
      sendCommand: (_target, method, params, callback) => {
        calls.push({ method, params });
        if (method === 'Page.getFrameTree') {
          callback({
            frameTree: {
              frame: { id: 'root', url: 'https://example.com/' },
              childFrames: Array.from({ length: frameCount }, (_, index) => ({
                frame: { id: `frame-${index}`, url: `https://frame-${index}.example/` },
              })),
            },
          });
        } else if (method === 'Page.createIsolatedWorld') {
          pendingWorlds.push({ params, callback });
        } else {
          callback({});
        }
      },
    },
  };

  const controller = new CdpController();
  controller.commandTimeoutMs = 5000;
  const started = Date.now();
  const outcome = await controller.eachChildFrame({ tabId: 1 }, {
    filter: () => true,
    timeoutMs: 80,
  }, async (scope, _meta, commandOptions) => controller.evaluate(scope.target, '1', {
    contextId: scope.contextId,
    ...commandOptions,
  }));

  assert.ok(Date.now() - started < 500, 'frame operation exceeded its shared deadline');
  assert.equal(calls.filter(({ method }) => method === 'Page.createIsolatedWorld').length, MAX_FRAME_CONCURRENCY);
  assert.equal(outcome.unread.length, frameCount);

  for (const { params, callback } of pendingWorlds) {
    callback({ executionContextId: params.frameId });
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.some(({ method }) => method === 'Runtime.evaluate'), false);
  calls.length = 0;
  pendingWorlds.length = 0;
  controller.commandTimeoutMs = 80;
  const bodyStarted = Date.now();
  const body = await controller.readFrameTexts({ tabId: 1 });
  assert.ok(Date.now() - bodyStarted < 500, 'frame body read exceeded its shared deadline');
  assert.equal(body.text, '');
  assert.match(body.notes[0], /^\[읽지 못한 프레임:/);
  assert.equal(calls.filter(({ method }) => method === 'Page.createIsolatedWorld').length, MAX_FRAME_CONCURRENCY);
  for (const { params, callback } of pendingWorlds) {
    callback({ executionContextId: params.frameId });
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.some(({ method }) => method === 'Runtime.evaluate'), false);

});

test('child-frame snapshots share the CDP concurrency cap with custom-role requests', async (t) => {
  const previousChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = previousChrome; });
  const frameCount = MAX_FRAME_CONCURRENCY;
  const evaluationCounts = new Map();
  let activeCommands = 0;
  let peakCommands = 0;

  globalThis.chrome = {
    runtime: {},
    debugger: {
      sendCommand: (target, method, _params, callback) => {
        activeCommands += 1;
        peakCommands = Math.max(peakCommands, activeCommands);
        const sessionId = target.sessionId || '';
        const delay = method === 'Runtime.evaluate' && sessionId !== 'session-0' && !evaluationCounts.has(sessionId)
          ? 40
          : method === 'Accessibility.getPartialAXTree' ? 40 : 5;
        setTimeout(() => {
          activeCommands -= 1;
          if (method === 'Page.getFrameTree') {
            const frame = sessionId
              ? { id: `${sessionId}-root`, url: `https://${sessionId}.example/` }
              : { id: 'root', url: 'https://example.com/' };
            callback({ frameTree: { frame } });
            return;
          }
          if (method === 'Runtime.evaluate') {
            const count = evaluationCounts.get(sessionId) || 0;
            evaluationCounts.set(sessionId, count + 1);
            if (count === 0) {
              callback({ result: { value: frameCount } });
            } else if (count === 1) {
              callback({ result: { objectId: `${sessionId}-elements` } });
            } else {
              callback({
                result: {
                  value: {
                    url: `https://${sessionId}.example/`,
                    interactiveElements: [],
                    visibleText: '',
                  },
                },
              });
            }
            return;
          }
          if (method === 'Runtime.getProperties') {
            callback({
              result: Array.from({ length: frameCount }, (_, index) => ({
                name: String(index),
                value: { objectId: `${sessionId}-element-${index}` },
              })),
            });
            return;
          }
          if (method === 'Accessibility.getPartialAXTree') {
            callback({ nodes: [{ ignored: false, role: { value: 'button' }, backendDOMNodeId: 1 }] });
            return;
          }
          if (method === 'Runtime.callFunctionOn') {
            callback({ result: { value: [] } });
            return;
          }
          callback({});
        }, delay);
      },
    },
  };

  const controller = new CdpController();
  controller.childSessions = new Map(Array.from({ length: frameCount }, (_, index) => {
    const sessionId = `session-${index}`;
    return [sessionId, { type: 'iframe', sessionId, url: `https://frame-${index}.example/` }];
  }));
  controller.frameContext = async () => ({ x: 0, y: 0 });
  const snapshot = {
    url: 'https://example.com/',
    viewport: { width: 1280, height: 800 },
    crossOriginFrames: [],
    interactiveElements: [],
    visibleText: '',
  };

  await controller.collectChildFrames({ tabId: 1 }, snapshot);

  assert.ok(peakCommands > 1, `peak concurrency was ${peakCommands}, expected parallel commands`);
  assert.ok(peakCommands <= MAX_FRAME_CONCURRENCY, `peak concurrency ${peakCommands} exceeded ${MAX_FRAME_CONCURRENCY}`);
  assert.equal(snapshot.unreadFrames, undefined);
});

test('child-frame search does not send a command after late frame preparation', async (t) => {
  const previousChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = previousChrome; });
  const calls = [];
  const { promise: preparationStarted, resolve: startPreparation } = Promise.withResolvers();
  const { promise: preparation, resolve: finishPreparation } = Promise.withResolvers();
  globalThis.chrome = {
    runtime: {},
    debugger: {
      sendCommand: (_target, method, _params, callback) => {
        calls.push(method);
        if (method === 'Page.getFrameTree') {
          callback({
            frameTree: {
              frame: { id: 'root', url: 'https://example.com/' },
              childFrames: [{ frame: { id: 'child', url: 'https://child.example/' } }],
            },
          });
        } else if (method === 'Page.createIsolatedWorld') {
          callback({ executionContextId: 1 });
        } else {
          callback({ result: { value: { ok: true } } });
        }
      },
    },
  };

  const controller = new CdpController();
  const search = controller.findInChildFrames({ tabId: 2 }, async () => {
    startPreparation();
    await preparation;
    return 'late-search';
  });
  await preparationStarted;
  const result = await search;
  assert.equal(result.ok, false);
  assert.deepEqual(result.unreadFrames, ['https://child.example/']);

  finishPreparation();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.includes('Runtime.evaluate'), false);
});

test('modal table frame lookup shares its deadline with every CDP command', async (t) => {
  const previousChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = previousChrome; });
  const calls = [];
  let delayOwner = false;
  globalThis.chrome = {
    runtime: {},
    debugger: {
      sendCommand: (_target, method, _params, callback) => {
        calls.push(method);
        if (method === 'DOM.getFrameOwner') {
          if (delayOwner) setTimeout(() => callback({ backendNodeId: 1 }), 40);
          else callback({ backendNodeId: 1 });
        } else if (method === 'DOM.resolveNode') {
          callback({ object: { objectId: 'owner' } });
        } else if (method === 'Runtime.callFunctionOn') {
          callback({ result: { value: true } });
        } else {
          callback({});
        }
      },
    },
  };

  const target = { tabId: 1 };
  const controller = new CdpController();
  controller.withSession = async (_tabId, run) => run(target);
  controller.scopeFor = async () => ({ target, contextId: 1 });
  controller.evaluateScoped = async () => ({ ok: false, reason: 'no_table', hasActiveModal: true });
  let commandOptions = { deadline: Date.now() + 500, signal: new AbortController().signal };
  controller.eachChildFrame = async (_target, _options, visit) => {
    await visit(
      { target, contextId: 1, commandOptions },
      { frameId: 'child', sessionId: '' },
      commandOptions,
      new Map(),
    );
    return { unread: [], uncertainBlankCount: 0 };
  };
  const commands = [];
  const sendCommand = controller.sendCommand.bind(controller);
  controller.sendCommand = (...args) => {
    commands.push({ method: args[1], options: args[4] });
    return sendCommand(...args);
  };

  await controller.extractTable(1, {});

  const modalCommands = commands.filter(({ method }) => [
    'DOM.getFrameOwner',
    'DOM.resolveNode',
    'Runtime.callFunctionOn',
    'Runtime.releaseObject',
  ].includes(method));
  assert.deepEqual(modalCommands.map(({ method }) => method), [
    'DOM.getFrameOwner',
    'DOM.resolveNode',
    'Runtime.callFunctionOn',
    'Runtime.releaseObject',
  ]);
  assert.ok(modalCommands.every(({ options }) => options === commandOptions));

  calls.length = 0;
  commands.length = 0;
  delayOwner = true;
  commandOptions = { deadline: Date.now() + 10, signal: new AbortController().signal };

  await controller.extractTable(1, {});
  await timersPromises.setTimeout(60);

  assert.deepEqual(calls, ['DOM.getFrameOwner']);
  assert.deepEqual(commands.map(({ method }) => method), ['DOM.getFrameOwner']);
});

test('find and observation report an unavailable child-frame tree', async (t) => {
  const previousChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = previousChrome; });
  const calls = [];
  globalThis.chrome = {
    runtime: {},
    debugger: {
      sendCommand: (_target, method, _params, callback) => {
        calls.push(method);
        callback({});
      },
    },
  };

  const target = { tabId: 3 };
  const controller = new CdpController();
  controller.withSession = async (_tabId, run) => run(target);
  controller.scopeFor = async () => ({ target, contextId: 1 });
  controller.evaluateScoped = async () => ({ ok: false });
  const result = await controller.find(3, { query: 'missing' });
  assert.deepStrictEqual(result, {
    ok: false,
    reason: 'not_found',
    detail: '[프레임 목록을 확인하지 못했습니다.]',
  });

  const snapshot = {
    url: 'https://example.com/',
    crossOriginFrames: [],
    viewport: {},
    interactiveElements: [],
  };
  await controller.collectChildFrames(target, snapshot);
  assert.equal(snapshot.frameReadIncomplete, true);
  assert.match(snapshot.overflowNote, /\[프레임 목록을 확인하지 못했습니다\.\]/);
  assert.deepStrictEqual(calls, ['Page.getFrameTree', 'Page.getFrameTree']);
});

test('blockingDialogFields and buildObservationPrompt cap long dialog messages while preserving surrogate boundaries and metadata', () => {
  const controller = new CdpController();
  controller.session = { tabId: 10, target: { tabId: 10 }, token: 1 };

  const shortMessage = '계속 진행할까요? 😊';
  controller.pendingDialog = { type: 'confirm', message: shortMessage, tabId: 11, url: 'https://popup.example/path?token=secret' };
  const shortFields = controller.blockingDialogFields({ tabId: 10 });
  assert.equal(shortFields.dialogType, 'confirm');
  assert.equal(shortFields.dialogMessage, shortMessage);
  assert.equal(shortFields.blockingDialog.tabId, 11);
  assert.equal(shortFields.blockingDialog.url, 'https://popup.example/path');

  const shortPrompt = buildObservation({
    step: 1,
    url: 'https://example.com/',
    title: 'Example',
    dialogType: shortFields.dialogType,
    dialogMessage: shortFields.dialogMessage,
  });
  assert.match(shortPrompt, /A JavaScript dialog is open \(confirm\): 계속 진행할까요\? 😊/);

  const longMessage = `${'가'.repeat(DIALOG_MESSAGE_CAP - 1)}🚀${'나'.repeat(500)}`;
  controller.pendingDialog = { type: 'prompt', message: longMessage, tabId: 11, url: 'https://popup.example/form?code=123' };
  const longFields = controller.blockingDialogFields({ tabId: 10 });
  assert.equal(longFields.dialogType, 'prompt');
  assert.equal(longFields.blockingDialog.tabId, 11);
  assert.equal(longFields.blockingDialog.url, 'https://popup.example/form');
  assert.match(longFields.dialogMessage, new RegExp(`^가{${DIALOG_MESSAGE_CAP - 1}}\\n\\[truncated: showing ${DIALOG_MESSAGE_CAP - 1} of ${longMessage.length} chars\\]$`));
  assert.equal(longFields.dialogMessage.includes('\uD83D'), false);

  const longPrompt = buildObservation({
    step: 2,
    url: 'https://example.com/',
    title: 'Example',
    dialogType: longFields.dialogType,
    dialogMessage: longFields.dialogMessage,
  });
  assert.equal((longPrompt.match(/\[truncated:/g) || []).length, 1);

  const rawLongPrompt = buildObservation({
    step: 3,
    url: 'https://example.com/',
    title: 'Example',
    dialogType: 'alert',
    dialogMessage: longMessage,
  });
  assert.match(rawLongPrompt, new RegExp(`\\[truncated: showing ${DIALOG_MESSAGE_CAP - 1} of ${longMessage.length} chars\\]`));

  controller.session.dialogScopeError = () => 'outside scope';
  const scopedFields = controller.blockingDialogFields({ tabId: 10 });
  assert.deepStrictEqual(scopedFields, { blockingDialog: { reason: 'outside scope' }, dialogMessage: '', dialogType: '' });
});

test('scopeFor propagates CDP command timeout instead of falling back to the main world', async () => {
  const controller = new CdpController();
  const calls = [];
  controller.sendCommand = async (_target, method) => {
    calls.push(method);
    const err = new Error(`CDP 응답 시간 초과: ${method}`);
    err.isCommandTimeout = true;
    throw err;
  };

  await assert.rejects(
    () => controller.scopeFor({ tabId: 1 }),
    (err) => err?.isCommandTimeout === true && /Page\.getFrameTree/.test(err.message),
  );
  assert.deepEqual(calls, ['Page.getFrameTree']);

  calls.length = 0;
  controller.sendCommand = async (_target, method) => {
    calls.push(method);
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
    const err = new Error(`CDP 응답 시간 초과: ${method}`);
    err.isCommandTimeout = true;
    throw err;
  };

  await assert.rejects(
    () => controller.scopeFor({ tabId: 1 }),
    (err) => err?.isCommandTimeout === true && /Page\.createIsolatedWorld/.test(err.message),
  );
  assert.deepEqual(calls, ['Page.getFrameTree', 'Page.createIsolatedWorld']);
});

test('captureSnapshot shares one deadline across scope, fingerprint, and DOM snapshot and stops immediately on timeout', async () => {
  const target = { tabId: 7 };

  const scopeTimeoutController = new CdpController();
  const scopeCalls = [];
  scopeTimeoutController.sendCommand = async (_target, method, _params, _timeoutMs, options) => {
    scopeCalls.push({ method, deadline: options?.deadline });
    if (method === 'Page.getFrameTree') {
      const err = new Error('CDP 응답 시간 초과: Page.getFrameTree');
      err.isCommandTimeout = true;
      throw err;
    }
    return {};
  };
  await assert.rejects(
    () => scopeTimeoutController.captureSnapshot(7, target, false),
    (err) => err?.isCommandTimeout === true && /Page\.getFrameTree/.test(err.message),
  );
  assert.deepEqual(scopeCalls.map((call) => call.method), ['Page.getFrameTree']);
  assert.ok(Number.isFinite(scopeCalls[0].deadline));

  const fingerprintTimeoutController = new CdpController();
  const fingerprintCalls = [];
  fingerprintTimeoutController.sendCommand = async (_target, method, _params, _timeoutMs, options) => {
    fingerprintCalls.push({ method, deadline: options?.deadline });
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 11 };
    if (method === 'Runtime.evaluate') {
      const err = new Error('CDP 응답 시간 초과: Runtime.evaluate');
      err.isCommandTimeout = true;
      throw err;
    }
    return {};
  };
  await assert.rejects(
    () => fingerprintTimeoutController.captureSnapshot(7, target, false),
    (err) => err?.isCommandTimeout === true && /Runtime\.evaluate/.test(err.message),
  );
  assert.deepEqual(fingerprintCalls.map((call) => call.method), [
    'Page.getFrameTree',
    'Page.createIsolatedWorld',
    'Runtime.evaluate',
  ]);
  const sharedDeadline = fingerprintCalls[0].deadline;
  assert.ok(Number.isFinite(sharedDeadline));
  assert.ok(fingerprintCalls.every((call) => call.deadline === sharedDeadline));

  const domSnapshotController = new CdpController();
  const snapshotCalls = [];
  let evalIndex = 0;
  domSnapshotController.sendCommand = async (_target, method, _params, _timeoutMs, options) => {
    snapshotCalls.push({ method, deadline: options?.deadline });
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', url: 'https://example.com/' } } };
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 12 };
    if (method === 'Runtime.evaluate') {
      evalIndex += 1;
      if (evalIndex === 1) return { result: { value: { url: 'https://example.com/', fingerprint: 'fp-1' } } };
      if (evalIndex === 2) return { result: { value: 0 } };
      return {
        result: {
          value: {
            url: 'https://example.com/',
            title: 'Example',
            visibleText: 'Hello',
            interactiveElements: [],
            crossOriginFrames: [],
            viewport: { width: 800, height: 600 },
          },
        },
      };
    }
    return {};
  };
  const snap = await domSnapshotController.captureSnapshot(7, target, false);
  assert.equal(snap.url, 'https://example.com/');
  const mainDeadlines = snapshotCalls.slice(0, 5).map((call) => call.deadline);
  assert.ok(Number.isFinite(mainDeadlines[0]));
  assert.ok(mainDeadlines.every((value) => value === mainDeadlines[0]));
});

test('AgentLoop skips automatic observePage retry after a CDP command timeout while still retrying transient failures', async (t) => {
  const previousChrome = globalThis.chrome;
  const tab = { id: 1, windowId: 1, url: 'https://example.com/', title: 'Example', active: true };
  globalThis.chrome = {
    tabs: {
      get: async () => tab,
      query: async () => [tab],
      update: async () => tab,
    },
    storage: {
      local: {
        get: async () => ({}),
      },
    },
  };
  t.after(() => { globalThis.chrome = previousChrome; });

  let timeoutObservations = 0;
  const timeoutLoop = new AgentLoop({
    cdpController: {
      async takeSnapshot() {
        timeoutObservations += 1;
        const err = new Error('CDP 응답 시간 초과: Runtime.evaluate');
        err.isCommandTimeout = true;
        throw err;
      },
    },
    maxSteps: 1,
  });
  const timeoutResult = await timeoutLoop.start({
    goal: 'Inspect page',
    targetTabId: 1,
    bridgeClient: {
      async queryAction() {
        return {
          success: true,
          action: { action: 'done', message: 'stopped after unreadable page', reason: 'done' },
        };
      },
    },
  });
  assert.partialDeepStrictEqual(timeoutResult, {
    success: false,
    outcome: 'incomplete',
    reason: 'stopped after unreadable page',
  });
  assert.equal(timeoutObservations, 1);

  let transientObservations = 0;
  const transientLoop = new AgentLoop({
    cdpController: {
      async takeSnapshot() {
        transientObservations += 1;
        if (transientObservations === 1) throw new Error('Execution context was destroyed');
        return {
          url: 'https://example.com/',
          title: 'Example',
          visibleText: 'Recovered',
          interactiveElements: [],
        };
      },
    },
    maxSteps: 1,
  });
  const transientResult = await transientLoop.start({
    goal: 'Inspect page',
    targetTabId: 1,
    bridgeClient: {
      async queryAction() {
        return {
          success: true,
          action: { action: 'done', message: 'recovered', reason: 'done' },
        };
      },
    },
  });
  assert.equal(transientResult.success, true);
  assert.equal(transientObservations, 2);
});

test('readText and extractTable handle bad_ref, scopeOptions, scopeFor failures, and dialog rethrows', async () => {
  const target = { tabId: 4 };
  for (const method of ['readText', 'extractTable']) {
    const controller = new CdpController();
    controller.withSession = async (_tabId, run) => run(target);
    let scopeCalls = 0;
    controller.scopeFor = async () => {
      scopeCalls += 1;
      return { target, contextId: 1 };
    };
    assert.deepStrictEqual(await controller[method](4, { ref: 'bad-ref' }), { ok: false, reason: 'bad_ref' });
    assert.equal(scopeCalls, 0);

    const seenScopeOptions = [];
    controller.scopeFor = async (_target, options) => {
      seenScopeOptions.push(options);
      throw new Error('frame detached');
    };
    assert.deepStrictEqual(
      await controller[method](4, { ref: '12', frameId: 'f-1', sessionId: 's-1', sourceAllowed: () => true }),
      { ok: false, reason: 'not_found' },
    );
    assert.deepStrictEqual(
      await controller[method](4, { frameId: 'f-1', sessionId: 's-1' }),
      { ok: false, reason: 'not_found' },
    );
    assert.deepStrictEqual(seenScopeOptions, [
      { sessionId: 's-1', frameId: 'f-1', allowMainWorld: false },
      { allowMainWorld: true },
    ]);

    const dialogError = Object.assign(new Error('dialog open'), { isDialogOpened: true });
    controller.scopeFor = async () => { throw dialogError; };
    await assert.rejects(() => controller[method](4, {}), (err) => err === dialogError);
  }
});

test('findSearch and find merge child-frame failure metadata and apply default failure reasons', async () => {
  const target = { tabId: 5 };
  const cases = [
    { method: 'findSearch', args: {}, defaultReason: 'search_failed' },
    { method: 'find', args: { query: 'missing' }, defaultReason: 'not_found' },
  ];

  for (const { method, args, defaultReason } of cases) {
    const controller = new CdpController();
    controller.withSession = async (_tabId, run) => run(target);
    controller.scopeFor = async () => ({ target, contextId: 1 });

    controller.evaluateScoped = async () => ({ ok: false });
    controller.findInChildFrames = async () => null;
    assert.deepStrictEqual(await controller[method](5, args), { ok: false, reason: defaultReason });

    controller.evaluateScoped = async () => ({ ok: false, detail: 'main note' });
    controller.findInChildFrames = async () => ({
      ok: false,
      unreadFrames: ['https://a.example'],
      uncertainBlankCount: 2,
      detail: 'child note',
    });
    assert.deepStrictEqual(await controller[method](5, args), {
      ok: false,
      reason: defaultReason,
      unreadFrames: ['https://a.example'],
      uncertainBlankCount: 2,
      detail: 'main note\nchild note',
    });

    controller.evaluateScoped = async () => ({ ok: false, reason: 'custom_reason', unreadFrames: [], uncertainBlankCount: 0 });
    controller.findInChildFrames = async () => ({
      ok: false,
      unreadFrames: [],
      uncertainBlankCount: 0,
      detail: 'only child detail',
    });
    assert.deepStrictEqual(await controller[method](5, args), {
      ok: false,
      reason: 'custom_reason',
      detail: 'only child detail',
    });
  }
});

test('snapshotWithMatches resolves custom-role nodes with bounded concurrency, preserves order, and marks partial failures', async () => {
  const controller = new CdpController();
  const matches = Array.from({ length: 10 }, (_, index) => ({
    backendDOMNodeId: index + 1,
    role: index % 2 === 0 ? 'button' : 'tab',
  }));
  let inFlight = 0;
  let maxInFlight = 0;
  let started = 0;
  const pending = new Map();
  let callFunctionArgs = null;
  const releasedGroups = [];

  controller.sendCommand = async (_target, method, params) => {
    if (method === 'DOM.resolveNode') {
      inFlight += 1;
      started += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => {
        pending.set(params.backendNodeId, resolve);
        if (pending.size === MAX_FRAME_CONCURRENCY || started === matches.length) {
          const batch = [...pending.entries()].reverse();
          pending.clear();
          queueMicrotask(() => {
            for (const [, release] of batch) release();
          });
        }
      });
      inFlight -= 1;
      if (params.backendNodeId === 3) return { object: {} };
      if (params.backendNodeId === 7) throw new Error('No node with given id found');
      return { object: { objectId: `obj-${params.backendNodeId}` } };
    }
    if (method === 'Runtime.evaluate') {
      return { result: { objectId: 'holder-1' } };
    }
    if (method === 'Runtime.callFunctionOn') {
      callFunctionArgs = params.arguments;
      return { result: { value: { url: 'https://example.com/', interactiveElements: [] } } };
    }
    if (method === 'Runtime.releaseObjectGroup') {
      releasedGroups.push(params.objectGroup);
      return {};
    }
    return {};
  };

  const result = await controller.snapshotWithMatches({ target: { tabId: 1 }, contextId: 5 }, {}, matches);
  assert.equal(maxInFlight, MAX_FRAME_CONCURRENCY);
  assert.equal(result.customRoleIncomplete, true);
  assert.equal(releasedGroups.length, 1);

  const expectedIds = [1, 2, 4, 5, 6, 8, 9, 10];
  assert.deepEqual(
    callFunctionArgs.slice(1).map((arg) => arg.objectId),
    expectedIds.map((id) => `obj-${id}`),
  );
  assert.deepEqual(
    callFunctionArgs[0].value,
    expectedIds.map((id) => ((id - 1) % 2 === 0 ? 'button' : 'tab')),
  );
});

test('snapshotWithMatches propagates dialog and context-lost errors while releasing the object group', async () => {
  for (const makeError of [
    () => Object.assign(new Error('dialog opened'), { isDialogOpened: true }),
    () => new Error('Execution context was destroyed'),
  ]) {
    const controller = new CdpController();
    const matches = Array.from({ length: 8 }, (_, index) => ({
      backendDOMNodeId: index + 1,
      role: 'button',
    }));
    const releasedGroups = [];
    controller.sendCommand = async (_target, method, params) => {
      if (method === 'DOM.resolveNode') {
        await Promise.resolve();
        if (params.backendNodeId === 2) throw makeError();
        return { object: { objectId: `obj-${params.backendNodeId}` } };
      }
      if (method === 'Runtime.releaseObjectGroup') {
        releasedGroups.push(params.objectGroup);
        return {};
      }
      return {};
    };

    await assert.rejects(
      () => controller.snapshotWithMatches({ target: { tabId: 1 }, contextId: 5 }, {}, matches),
      (err) => Boolean(err?.isDialogOpened || /Execution context was destroyed/.test(err?.message || '')),
    );
    assert.equal(releasedGroups.length, 1);
  }
});

test('partialCustomRoles filters numeric own properties, passes contextId and objectGroup, and releases the object group', async () => {
  const controller = new CdpController();
  const axObjectIds = [];
  const releasedGroups = [];
  let evaluateParams = null;
  let getPropertiesParams = null;
  let callFunctionParams = null;

  controller.sendCommand = async (_target, method, params) => {
    if (method === 'Runtime.evaluate') {
      evaluateParams = params;
      return { result: { objectId: 'elements-array-1' } };
    }
    if (method === 'Runtime.getProperties') {
      getPropertiesParams = params;
      return {
        result: [
          { name: '0', value: { objectId: 'el-0' } },
          { name: '1', value: { type: 'undefined' } },
          { name: 'length', value: { type: 'number', value: 3 } },
          { name: 'extra', value: { objectId: 'el-extra' } },
          { name: '2', value: { objectId: 'el-2' } },
        ],
      };
    }
    if (method === 'Accessibility.getPartialAXTree') {
      axObjectIds.push(params.objectId);
      if (params.objectId === 'el-0') {
        return { nodes: [{ ignored: false, role: { value: 'button' }, backendDOMNodeId: 101 }] };
      }
      if (params.objectId === 'el-2') {
        return { nodes: [{ ignored: false, role: { value: 'tab' }, backendDOMNodeId: 103 }] };
      }
      return { nodes: [] };
    }
    if (method === 'Runtime.callFunctionOn') {
      callFunctionParams = params;
      return { result: { value: ['button', '', 'tab'] } };
    }
    if (method === 'Runtime.releaseObjectGroup') {
      releasedGroups.push(params.objectGroup);
      return {};
    }
    return {};
  };

  const result = await controller.partialCustomRoles({ target: { tabId: 1 }, contextId: 7 });
  assert.equal(evaluateParams.returnByValue, false);
  assert.equal(evaluateParams.contextId, 7);
  assert.match(evaluateParams.objectGroup, /^agy-custom-element-roles-/);
  assert.deepEqual(getPropertiesParams, { objectId: 'elements-array-1', ownProperties: true });
  assert.deepEqual(axObjectIds.sort(), ['el-0', 'el-2']);
  assert.equal(callFunctionParams.objectId, 'elements-array-1');
  assert.deepEqual(result.matches, [
    { backendDOMNodeId: 101, role: 'button' },
    { backendDOMNodeId: 103, role: 'tab' },
  ]);
  assert.deepEqual(releasedGroups, [evaluateParams.objectGroup]);
});

test('partialCustomRoles propagates Runtime.evaluate exceptionDetails and releases the object group', async () => {
  const controller = new CdpController();
  const releasedGroups = [];
  let evalObjectGroup = null;

  controller.sendCommand = async (_target, method, params) => {
    if (method === 'Runtime.evaluate') {
      evalObjectGroup = params.objectGroup;
      return { exceptionDetails: {} };
    }
    if (method === 'Runtime.releaseObjectGroup') {
      releasedGroups.push(params.objectGroup);
      return {};
    }
    return {};
  };

  await assert.rejects(
    () => controller.partialCustomRoles({ target: { tabId: 1 }, contextId: 7 }),
    /Custom element discovery failed/,
  );
  assert.match(evalObjectGroup, /^agy-custom-element-roles-/);
  assert.deepEqual(releasedGroups, [evalObjectGroup]);
});

test('customRoleDocumentIds filters numeric own properties, passes contextId and objectGroup, and releases the object group', async () => {
  const controller = new CdpController();
  const requestedObjectIds = [];
  const releasedGroups = [];
  let evaluateParams = null;
  let getPropertiesParams = null;

  controller.sendCommand = async (_target, method, params) => {
    if (method === 'DOM.getDocument') {
      return { root: { nodeId: 10 } };
    }
    if (method === 'Runtime.evaluate') {
      evaluateParams = params;
      return { result: { objectId: 'docs-array-1' } };
    }
    if (method === 'Runtime.getProperties') {
      getPropertiesParams = params;
      return {
        result: [
          { name: '0', value: { objectId: 'doc-0' } },
          { name: '1', value: { type: 'null' } },
          { name: 'length', value: { type: 'number', value: 3 } },
          { name: 'meta', value: { objectId: 'doc-meta' } },
          { name: '2', value: { objectId: 'doc-2' } },
        ],
      };
    }
    if (method === 'DOM.requestNode') {
      requestedObjectIds.push(params.objectId);
      return { nodeId: params.objectId === 'doc-0' ? 20 : 30 };
    }
    if (method === 'Runtime.releaseObjectGroup') {
      releasedGroups.push(params.objectGroup);
      return {};
    }
    return {};
  };

  const ids = await controller.customRoleDocumentIds({ target: { tabId: 1 }, contextId: 9 });
  assert.deepEqual(ids, [20, 30]);
  assert.match(evaluateParams.expression, /const docs = \[document\]/);
  assert.equal(evaluateParams.returnByValue, false);
  assert.equal(evaluateParams.contextId, 9);
  assert.match(evaluateParams.objectGroup, /^agy-custom-element-docs-/);
  assert.deepEqual(getPropertiesParams, { objectId: 'docs-array-1', ownProperties: true });
  assert.deepEqual(requestedObjectIds, ['doc-0', 'doc-2']);
  assert.deepEqual(releasedGroups, [evaluateParams.objectGroup]);
});

test('customRoleDocumentIds propagates Runtime.evaluate exceptionDetails and releases the object group', async () => {
  const controller = new CdpController();
  const releasedGroups = [];
  let evalObjectGroup = null;

  controller.sendCommand = async (_target, method, params) => {
    if (method === 'DOM.getDocument') {
      return { root: { nodeId: 10 } };
    }
    if (method === 'Runtime.evaluate') {
      evalObjectGroup = params.objectGroup;
      return { exceptionDetails: {} };
    }
    if (method === 'Runtime.releaseObjectGroup') {
      releasedGroups.push(params.objectGroup);
      return {};
    }
    return {};
  };

  await assert.rejects(
    () => controller.customRoleDocumentIds({ target: { tabId: 1 }, contextId: 9 }),
    /Frame document discovery failed/,
  );
  assert.match(evalObjectGroup, /^agy-custom-element-docs-/);
  assert.deepEqual(releasedGroups, [evalObjectGroup]);
});

test('snapshotWithMatches skips object-group release when no active matches and propagates holder exceptionDetails', async () => {
  const controller = new CdpController();
  const releasedGroups = [];
  let evaluatedDirect = false;

  controller.evaluate = async () => {
    evaluatedDirect = true;
    return { url: 'https://example.com/', interactiveElements: [] };
  };
  controller.sendCommand = async (_target, method, params) => {
    if (method === 'Runtime.releaseObjectGroup') {
      releasedGroups.push(params.objectGroup);
      return {};
    }
    return {};
  };

  const emptyResult = await controller.snapshotWithMatches({ target: { tabId: 1 }, contextId: 5 }, {}, [
    { backendDOMNodeId: 0, role: 'button' },
    { backendDOMNodeId: 1, role: '' },
  ]);
  assert.equal(evaluatedDirect, true);
  assert.deepEqual(emptyResult, { url: 'https://example.com/', interactiveElements: [] });
  assert.deepEqual(releasedGroups, []);

  let holderGroup = null;
  controller.sendCommand = async (_target, method, params) => {
    if (method === 'DOM.resolveNode') {
      return { object: { objectId: 'resolved-1' } };
    }
    if (method === 'Runtime.evaluate') {
      holderGroup = params.objectGroup;
      return { exceptionDetails: {} };
    }
    if (method === 'Runtime.releaseObjectGroup') {
      releasedGroups.push(params.objectGroup);
      return {};
    }
    return {};
  };

  await assert.rejects(
    () => controller.snapshotWithMatches({ target: { tabId: 1 }, contextId: 5 }, {}, [
      { backendDOMNodeId: 1, role: 'button' },
    ]),
    /Custom element snapshot failed/,
  );
  assert.match(holderGroup, /^agy-custom-element-roles-/);
  assert.deepEqual(releasedGroups, [holderGroup]);
});

test('object-group helpers release object groups on missing objectId across custom-role methods', async () => {
  const controller = new CdpController();
  const releasedGroups = [];
  const calledMethods = [];
  let lastGroup = null;

  controller.sendCommand = async (_target, method, params) => {
    calledMethods.push(method);
    if (method === 'DOM.getDocument') return { root: { nodeId: 10 } };
    if (method === 'DOM.resolveNode') return { object: { objectId: 'resolved-1' } };
    if (method === 'Runtime.evaluate') {
      lastGroup = params.objectGroup;
      return { result: {} };
    }
    if (method === 'Runtime.releaseObjectGroup') {
      releasedGroups.push(params.objectGroup);
      return {};
    }
    return {};
  };

  const partial = await controller.partialCustomRoles({ target: { tabId: 1 } });
  assert.deepEqual(partial, { signature: '', matches: [] });
  assert.equal(calledMethods.includes('Runtime.getProperties'), false);
  assert.deepEqual(releasedGroups, [lastGroup]);

  calledMethods.length = 0;
  releasedGroups.length = 0;
  const docIds = await controller.customRoleDocumentIds({ target: { tabId: 1 } });
  assert.deepEqual(docIds, [10]);
  assert.equal(calledMethods.includes('Runtime.getProperties'), false);
  assert.deepEqual(releasedGroups, [lastGroup]);

  calledMethods.length = 0;
  releasedGroups.length = 0;
  await assert.rejects(
    () => controller.snapshotWithMatches({ target: { tabId: 1 } }, {}, [
      { backendDOMNodeId: 1, role: 'button' },
    ]),
    /Custom element snapshot failed/,
  );
  assert.equal(calledMethods.includes('Runtime.callFunctionOn'), false);
  assert.deepEqual(releasedGroups, [lastGroup]);
});

test('withObjectGroup preserves the original error when Runtime.releaseObjectGroup rejects', async () => {
  const controller = new CdpController();
  const releasedGroups = [];
  let evalObjectGroup = null;

  controller.sendCommand = async (_target, method, params) => {
    if (method === 'Runtime.evaluate') {
      evalObjectGroup = params.objectGroup;
      return { exceptionDetails: {} };
    }
    if (method === 'Runtime.releaseObjectGroup') {
      releasedGroups.push(params.objectGroup);
      throw new Error('release failed');
    }
    return {};
  };

  await assert.rejects(
    () => controller.partialCustomRoles({ target: { tabId: 1 } }),
    /Custom element discovery failed/,
  );
  assert.match(evalObjectGroup, /^agy-custom-element-roles-/);
  assert.deepEqual(releasedGroups, [evalObjectGroup]);
});

test('captureSnapshot fingerprints external child frames concurrently and produces deterministic cache fingerprints regardless of completion order', async () => {
  const childCount = MAX_FRAME_CONCURRENCY + 2;
  const runWithOrder = async (reverse) => {
    const controller = new CdpController();
    controller.childSessions = new Map(Array.from({ length: childCount }, (_, index) => [
      `child-${index}`,
      { type: 'iframe', sessionId: `child-${index}`, url: `https://child-${index}.example/` },
    ]));
    let inFlight = 0;
    let maxInFlight = 0;
    let started = 0;
    let readDomCalls = 0;
    let reverseOrder = reverse;
    const pending = new Map();

    controller.sendCommand = async (target, method) => {
      const sessionId = target.sessionId || '';
      if (method === 'Page.getFrameTree') {
        if (sessionId) {
          return { frameTree: { frame: { id: `${sessionId}-root`, url: `https://${sessionId}.example/` } } };
        }
        return { frameTree: { frame: { id: 'root', url: 'https://example.com/' } } };
      }
      if (method === 'Page.createIsolatedWorld') {
        return { executionContextId: 1 };
      }
      if (method === 'Runtime.evaluate') {
        if (sessionId) {
          const index = Number(sessionId.replace('child-', ''));
          inFlight += 1;
          started += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((resolve) => {
            pending.set(index, resolve);
            if (pending.size === MAX_FRAME_CONCURRENCY || started % childCount === 0) {
              const batch = [...pending.entries()].sort((a, b) => (reverseOrder ? b[0] - a[0] : a[0] - b[0]));
              pending.clear();
              queueMicrotask(() => {
                for (const [, release] of batch) release();
              });
            }
          });
          inFlight -= 1;
          return {
            result: {
              value: {
                url: `https://${sessionId}.example/`,
                fingerprint: `fp-${sessionId}`,
                roleCandidateCount: 0,
                externalFrameUrls: [],
              },
            },
          };
        }
        return {
          result: {
            value: {
              url: 'https://example.com/',
              fingerprint: 'fp-main',
              needsExternalFrames: false,
              externalFrameUrls: [],
              roleCandidateCount: 0,
            },
          },
        };
      }
      return {};
    };
    controller.readDomSnapshot = async () => {
      readDomCalls += 1;
      return {
        url: 'https://example.com/',
        viewport: { width: 1280, height: 800 },
        crossOriginFrames: [],
        interactiveElements: [],
        visibleText: 'cached-body',
      };
    };
    controller.collectChildFrames = async () => {};

    await controller.captureSnapshot(7, { tabId: 7 }, false);
    return {
      controller,
      fingerprint: controller.cachedFingerprint,
      maxInFlight,
      getReadDomCalls: () => readDomCalls,
      setReverseOrder: (value) => { reverseOrder = value; },
    };
  };

  const forward = await runWithOrder(false);
  const reverse = await runWithOrder(true);

  assert.equal(forward.maxInFlight, MAX_FRAME_CONCURRENCY);
  assert.equal(reverse.maxInFlight, MAX_FRAME_CONCURRENCY);
  assert.ok(forward.fingerprint);
  assert.equal(forward.fingerprint, reverse.fingerprint);

  forward.setReverseOrder(true);
  const cached = await forward.controller.captureSnapshot(7, { tabId: 7 }, false);
  assert.equal(cached.visibleText, 'cached-body');
  assert.equal(forward.getReadDomCalls(), 1);
});

test('captureSnapshot reads nested frames without sessionId unlocked by inner externalFrameUrls under parallel fingerprinting', async () => {
  const controller = new CdpController();
  const contextByFrame = new Map([
    ['root', 1],
    ['frame-child', 2],
    ['frame-grandchild', 3],
    ['frame-great-grandchild', 4],
    ['frame-same-ignored', 5],
  ]);
  const frameByContext = new Map([...contextByFrame.entries()].map(([frameId, contextId]) => [contextId, frameId]));
  const evaluatedFrames = [];
  let grandchildFp = 'fp-grandchild-v1';
  let readDomCalls = 0;

  controller.sendCommand = async (_target, method, params) => {
    if (method === 'Page.getFrameTree') {
      return {
        frameTree: {
          frame: { id: 'root', url: 'https://example.com/' },
          childFrames: [
            {
              frame: { id: 'frame-child', parentId: 'root', url: 'https://partner.example/embed' },
              childFrames: [
                {
                  frame: { id: 'frame-grandchild', parentId: 'frame-child', url: 'https://example.com/nested-grandchild' },
                  childFrames: [
                    {
                      frame: { id: 'frame-great-grandchild', parentId: 'frame-grandchild', url: 'https://example.com/great-grandchild' },
                    },
                  ],
                },
              ],
            },
            {
              frame: { id: 'frame-same-ignored', parentId: 'root', url: 'https://example.com/normal-same-origin' },
            },
          ],
        },
      };
    }
    if (method === 'Page.createIsolatedWorld') {
      return { executionContextId: contextByFrame.get(params.frameId) };
    }
    if (method === 'Runtime.evaluate') {
      const frameId = frameByContext.get(params.contextId) || 'root';
      if (frameId === 'root') {
        return {
          result: {
            value: {
              url: 'https://example.com/',
              fingerprint: 'fp-main',
              needsExternalFrames: true,
              externalFrameUrls: [],
              roleCandidateCount: 0,
            },
          },
        };
      }
      evaluatedFrames.push(frameId);
      if (frameId === 'frame-child') {
        await Promise.resolve();
        return {
          result: {
            value: {
              url: 'https://partner.example/embed',
              fingerprint: 'fp-child',
              roleCandidateCount: 0,
              externalFrameUrls: ['https://example.com/nested-grandchild'],
            },
          },
        };
      }
      if (frameId === 'frame-grandchild') {
        await Promise.resolve();
        return {
          result: {
            value: {
              url: 'https://example.com/nested-grandchild',
              fingerprint: grandchildFp,
              roleCandidateCount: 0,
              externalFrameUrls: ['https://example.com/great-grandchild'],
            },
          },
        };
      }
      if (frameId === 'frame-great-grandchild') {
        return {
          result: {
            value: {
              url: 'https://example.com/great-grandchild',
              fingerprint: 'fp-great-grandchild',
              roleCandidateCount: 0,
              externalFrameUrls: [],
            },
          },
        };
      }
      return {
        result: {
          value: {
            url: 'https://example.com/normal-same-origin',
            fingerprint: 'fp-ignored',
            roleCandidateCount: 0,
            externalFrameUrls: [],
          },
        },
      };
    }
    return {};
  };

  controller.readDomSnapshot = async () => {
    readDomCalls += 1;
    return {
      url: 'https://example.com/',
      viewport: { width: 1280, height: 800 },
      crossOriginFrames: [],
      interactiveElements: [],
      visibleText: `body-v${readDomCalls}`,
    };
  };
  controller.collectChildFrames = async () => {};

  const first = await controller.captureSnapshot(8, { tabId: 8 }, false);
  assert.equal(first.visibleText, 'body-v1');
  assert.equal(readDomCalls, 1);
  assert.deepEqual(evaluatedFrames, ['frame-child', 'frame-grandchild', 'frame-great-grandchild']);
  const firstFingerprint = controller.cachedFingerprint;
  assert.ok(firstFingerprint.includes('fp-grandchild-v1'));
  assert.ok(firstFingerprint.includes('fp-great-grandchild'));

  const second = await controller.captureSnapshot(8, { tabId: 8 }, false);
  assert.equal(second.visibleText, 'body-v1');
  assert.equal(readDomCalls, 1);

  grandchildFp = 'fp-grandchild-v2';
  const third = await controller.captureSnapshot(8, { tabId: 8 }, false);
  assert.equal(third.visibleText, 'body-v2');
  assert.equal(readDomCalls, 2);
  assert.notEqual(controller.cachedFingerprint, firstFingerprint);
  assert.ok(controller.cachedFingerprint.includes('fp-grandchild-v2'));
});

test('snapshotWithMatches stops scheduling remaining DOM.resolveNode calls after a fatal error', async () => {
  for (const makeError of [
    () => Object.assign(new Error('dialog opened'), { isDialogOpened: true }),
    () => new Error('Execution context was destroyed'),
  ]) {
    const controller = new CdpController();
    const matches = Array.from({ length: 8 }, (_, index) => ({
      backendDOMNodeId: index + 1,
      role: 'button',
    }));
    const startedIds = [];
    const deferredById = new Map();
    const releasedGroups = [];
    const { promise: fourStarted, resolve: notifyFourStarted } = Promise.withResolvers();

    controller.sendCommand = async (_target, method, params) => {
      if (method === 'DOM.resolveNode') {
        startedIds.push(params.backendNodeId);
        const { promise, resolve, reject } = Promise.withResolvers();
        deferredById.set(params.backendNodeId, { resolve, reject });
        if (startedIds.length === MAX_FRAME_CONCURRENCY) notifyFourStarted();
        return promise;
      }
      if (method === 'Runtime.releaseObjectGroup') {
        releasedGroups.push(params.objectGroup);
        return {};
      }
      return {};
    };

    const runPromise = controller.snapshotWithMatches({ target: { tabId: 1 }, contextId: 5 }, {}, matches);
    const rejection = assert.rejects(
      () => runPromise,
      (err) => Boolean(err?.isDialogOpened || /Execution context was destroyed/.test(err?.message || '')),
    );
    await fourStarted;
    assert.deepEqual(startedIds, [1, 2, 3, 4]);

    deferredById.get(2).reject(makeError());
    await new Promise((resolve) => setImmediate(resolve));
    for (const id of [1, 3, 4]) {
      deferredById.get(id).resolve({ object: { objectId: `obj-${id}` } });
    }

    await rejection;
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(startedIds, [1, 2, 3, 4]);
    assert.equal(releasedGroups.length, 1);
  }
});

test('captureSnapshot shares the CDP concurrency cap across child-frame custom-role discovery', async (t) => {
  const previousChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = previousChrome; });
  const frameCount = MAX_FRAME_CONCURRENCY;
  const expectedAxCalls = frameCount * frameCount;
  const evaluationCounts = new Map();
  const pendingAx = [];
  let activeCommands = 0;
  let peakCommands = 0;
  let activeAxCalls = 0;
  let peakAxCalls = 0;
  let totalAxCalls = 0;

  globalThis.chrome = {
    runtime: {},
    debugger: {
      sendCommand: (target, method, _params, callback) => {
        activeCommands += 1;
        peakCommands = Math.max(peakCommands, activeCommands);
        const sessionId = target.sessionId || '';
        const isAx = method === 'Accessibility.getPartialAXTree';
        if (isAx) {
          activeAxCalls += 1;
          totalAxCalls += 1;
          peakAxCalls = Math.max(peakAxCalls, activeAxCalls);
          const axId = totalAxCalls;
          pendingAx.push(() => {
            activeCommands -= 1;
            activeAxCalls -= 1;
            callback({ nodes: [{ ignored: false, role: { value: 'button' }, backendDOMNodeId: axId }] });
          });
          if (pendingAx.length === MAX_FRAME_CONCURRENCY || totalAxCalls === expectedAxCalls) {
            const batch = pendingAx.splice(0, pendingAx.length);
            queueMicrotask(() => {
              for (const finish of batch) finish();
            });
          }
          return;
        }
        queueMicrotask(() => {
          activeCommands -= 1;
          if (method === 'Page.getFrameTree') {
            const frame = sessionId
              ? { id: `${sessionId}-root`, url: `https://${sessionId}.example/` }
              : { id: 'root', url: 'https://example.com/' };
            callback({ frameTree: { frame } });
            return;
          }
          if (method === 'Page.createIsolatedWorld') {
            callback({ executionContextId: 1 });
            return;
          }
          if (method === 'Runtime.evaluate') {
            if (!sessionId) {
              callback({
                result: {
                  value: {
                    url: 'https://example.com/',
                    fingerprint: 'fp-main',
                    needsExternalFrames: true,
                    externalFrameUrls: [],
                    roleCandidateCount: 0,
                  },
                },
              });
              return;
            }
            const count = evaluationCounts.get(sessionId) || 0;
            evaluationCounts.set(sessionId, count + 1);
            if (count === 0) {
              callback({
                result: {
                  value: {
                    url: `https://${sessionId}.example/`,
                    fingerprint: `fp-${sessionId}`,
                    roleCandidateCount: frameCount,
                    externalFrameUrls: [],
                  },
                },
              });
            } else if (count === 1) {
              callback({ result: { value: frameCount } });
            } else {
              callback({ result: { objectId: `${sessionId}-elements` } });
            }
            return;
          }
          if (method === 'Runtime.getProperties') {
            callback({
              result: Array.from({ length: frameCount }, (_, index) => ({
                name: String(index),
                value: { objectId: `${sessionId}-element-${index}` },
              })),
            });
            return;
          }
          if (method === 'Runtime.callFunctionOn') {
            callback({ result: { value: Array.from({ length: frameCount }, () => 'button') } });
            return;
          }
          callback({});
        });
      },
    },
  };

  const controller = new CdpController();
  controller.childSessions = new Map(Array.from({ length: frameCount }, (_, index) => {
    const sessionId = `session-${index}`;
    return [sessionId, { type: 'iframe', sessionId, url: `https://${sessionId}.example/` }];
  }));
  controller.readDomSnapshot = async () => ({
    url: 'https://example.com/',
    viewport: { width: 1280, height: 800 },
    crossOriginFrames: [],
    interactiveElements: [],
    visibleText: 'body',
  });
  controller.collectChildFrames = async () => {};

  await controller.captureSnapshot(9, { tabId: 9 }, false);

  assert.equal(totalAxCalls, expectedAxCalls);
  assert.equal(peakCommands, MAX_FRAME_CONCURRENCY);
  assert.equal(peakAxCalls, MAX_FRAME_CONCURRENCY);
  assert.ok(controller.cachedFingerprint);
});

test('beginSession and withDebugger reject when chrome.debugger API is unavailable', async (t) => {
  const previousChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = previousChrome; });
  globalThis.chrome = {};

  const controller = new CdpController();
  const existingSession = { tabId: 7, target: { tabId: 7 }, token: 3 };
  controller.session = existingSession;
  controller.sessionEpoch = 3;

  await assert.rejects(controller.beginSession(8), (err) => {
    assert.equal(err.message, 'chrome.debugger API not available');
    return true;
  });
  assert.equal(controller.sessionEpoch, 3);
  assert.equal(controller.session, existingSession);

  await assert.rejects(controller.withDebugger(8, async () => 'unreachable'), (err) => {
    assert.equal(err.message, 'chrome.debugger API not available');
    return true;
  });
});

test('abandoned attach detaches the target once a late attach resolves in beginSession, withDebugger, and attachPopupTab', async (t) => {
  const previousChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = previousChrome; });

  await t.test('beginSession detaches after attach timeout', async () => {
    const { promise: attachPromise, resolve: resolveAttach } = Promise.withResolvers();
    const detached = [];
    globalThis.chrome = {
      runtime: {},
      debugger: {
        attach: ({ tabId }) => (tabId === 11 ? attachPromise : Promise.resolve()),
        detach: async (target) => { detached.push(target.tabId); },
        sendCommand: (_target, _method, _params, callback) => { callback({}); },
      },
    };
    const controller = new CdpController();
    controller.commandTimeoutMs = 15;

    await assert.rejects(controller.beginSession(11), (err) => {
      assert.equal(err.message, 'CDP 응답 시간 초과: attach');
      assert.equal(err.isCommandTimeout, true);
      assert.equal(err.isDeadlineExceeded, false);
      return true;
    });
    assert.equal(controller.session, null);
    assert.deepEqual(detached, []);

    await controller.beginSession(10);
    const activeSession = controller.session;
    assert.equal(activeSession?.tabId, 10);

    resolveAttach();
    await timersPromises.setTimeout(10);
    assert.deepEqual(detached, [11]);
    assert.equal(controller.session, activeSession);
    await controller.endSession();
  });

  await t.test('withDebugger detaches after attach abort', async () => {
    const { promise: attachPromise, resolve: resolveAttach } = Promise.withResolvers();
    const detached = [];
    globalThis.chrome = {
      runtime: {},
      debugger: {
        attach: () => attachPromise,
        detach: async (target) => { detached.push(target.tabId); },
      },
    };
    const controller = new CdpController();
    const abortController = new AbortController();
    let workCalled = false;

    const pending = controller.withDebugger(12, async () => {
      workCalled = true;
    }, { signal: abortController.signal });
    await Promise.resolve();
    abortController.abort();

    await assert.rejects(pending, (err) => {
      assert.equal(err.message, 'CDP command aborted');
      assert.equal(err.isAborted, true);
      return true;
    });
    assert.equal(workCalled, false);
    assert.deepEqual(detached, []);

    resolveAttach();
    await timersPromises.setTimeout(10);
    assert.deepEqual(detached, [12]);
  });

  await t.test('attachPopupTab detaches on abandoned attach and preserves attachedByUs on already-attached errors', async () => {
    const { promise: popupAttachPromise, resolve: resolvePopupAttach } = Promise.withResolvers();
    const detached = [];
    globalThis.chrome = {
      runtime: {},
      debugger: {
        attach: async ({ tabId }) => {
          if (tabId === 21) return popupAttachPromise;
          if (tabId === 22) throw new Error('Another debugger is already attached');
        },
        detach: async (target) => { detached.push(target.tabId); },
        sendCommand: ({ tabId }, method, _params, callback) => {
          if (tabId === 22 && method === 'Page.enable') {
            globalThis.chrome.runtime.lastError = { message: 'popup enable failed' };
            callback();
            delete globalThis.chrome.runtime.lastError;
            return;
          }
          callback({});
        },
      },
    };
    const controller = new CdpController();
    await controller.beginSession(20);
    controller.commandTimeoutMs = 15;

    await controller.attachPopupTab(21, 20, controller.session);
    assert.equal(controller.popupTabs.has(21), false);
    resolvePopupAttach();
    await timersPromises.setTimeout(10);
    assert.deepEqual(detached, [21]);

    detached.length = 0;
    await controller.attachPopupTab(22, 20, controller.session);
    assert.equal(controller.popupTabs.has(22), false);
    assert.deepEqual(detached, []);

    await controller.endSession();
  });
});

test('invokeDebugger and sendCommand reject immediately on pre-aborted signals or expired deadlines', async (t) => {
  const previousChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = previousChrome; });

  let sendCommandCalls = 0;
  globalThis.chrome = {
    runtime: {},
    debugger: {
      sendCommand: () => { sendCommandCalls += 1; },
    },
  };
  const controller = new CdpController();
  const target = { tabId: 30 };

  const aborted = new AbortController();
  aborted.abort();

  let workCalled = false;
  await assert.rejects(
    controller.invokeDebugger(() => { workCalled = true; }, 'attach', {
      signal: aborted.signal,
      deadline: Date.now() - 10,
    }),
    (err) => {
      assert.equal(err.message, 'CDP command aborted');
      assert.equal(err.isAborted, true);
      return true;
    },
  );
  assert.equal(workCalled, false);

  await assert.rejects(
    controller.invokeDebugger(() => { workCalled = true; }, 'attach', {
      deadline: Date.now() - 1,
    }),
    (err) => {
      assert.equal(err.message, 'CDP 응답 시간 초과: attach');
      assert.equal(err.isCommandTimeout, true);
      assert.equal(err.isDeadlineExceeded, true);
      return true;
    },
  );
  assert.equal(workCalled, false);

  await assert.rejects(
    controller.sendCommand(target, 'Page.navigate', {}, 1000, {
      signal: aborted.signal,
      deadline: Date.now() - 10,
    }),
    (err) => {
      assert.equal(err.message, 'CDP command aborted');
      assert.equal(err.isAborted, true);
      return true;
    },
  );

  await assert.rejects(
    controller.sendCommand(target, 'Page.navigate', {}, 1000, {
      deadline: Date.now() - 1,
    }),
    (err) => {
      assert.equal(err.message, 'CDP 응답 시간 초과: Page.navigate');
      assert.equal(err.isCommandTimeout, true);
      assert.equal(err.isDeadlineExceeded, true);
      return true;
    },
  );
  assert.equal(sendCommandCalls, 0);
});

test('late sendCommand callbacks close late PDF streams and ignore post-timeout responses', async (t) => {
  const previousChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = previousChrome; });

  let pdfCallback = null;
  let evalCallback = null;
  const closedStreams = [];
  globalThis.chrome = {
    runtime: {},
    debugger: {
      sendCommand: (_target, method, params, callback) => {
        if (method === 'Page.printToPDF') {
          pdfCallback = callback;
          return;
        }
        if (method === 'Runtime.evaluate') {
          evalCallback = callback;
          return;
        }
        if (method === 'IO.close') {
          closedStreams.push(params.handle);
          callback({});
          return;
        }
        callback({});
      },
    },
  };

  const controller = new CdpController();
  const target = { tabId: 40 };

  await assert.rejects(
    controller.sendCommand(target, 'Page.printToPDF', { transferMode: 'ReturnAsStream' }, 15),
    (err) => {
      assert.equal(err.message, 'CDP 응답 시간 초과: Page.printToPDF');
      assert.equal(err.isCommandTimeout, true);
      assert.equal(err.isDeadlineExceeded, false);
      return true;
    },
  );

  pdfCallback({ stream: 'late-pdf-stream' });
  await Promise.resolve();
  assert.deepEqual(closedStreams, ['late-pdf-stream']);

  await assert.rejects(
    controller.sendCommand(target, 'Runtime.evaluate', { expression: '1' }, 15, {
      deadline: Date.now() + 10,
    }),
    (err) => {
      assert.equal(err.message, 'CDP 응답 시간 초과: Runtime.evaluate');
      assert.equal(err.isCommandTimeout, true);
      assert.equal(err.isDeadlineExceeded, true);
      return true;
    },
  );

  evalCallback({ result: { value: 1 } });
  assert.deepEqual(closedStreams, ['late-pdf-stream']);
});

test('cdp-controller.js export surface excludes removed dead re-exports', () => {
  assert.deepEqual(Object.keys(cdpController).sort(), [
    'CUSTOM_ROLE_ELEMENT_LIMIT',
    'CdpController',
    'FRAME_READ_TIMEOUT_MS',
    'MAX_CHILD_FRAMES',
    'MAX_FRAME_CONCURRENCY',
    'PAGE_FINGERPRINT_SCRIPT',
    'dispatchKeyPress',
    'findUploadAcceptMismatch',
    'flattenFrameTree',
    'formatConsoleRow',
    'formatExtractedTable',
    'formatNetworkRow',
    'hiddenSettleDelayMs',
    'isAbsolutePath',
    'isUploadPathAllowed',
    'keyDescriptor',
    'modifierBits',
    'networkIsQuiet',
    'redactFrameLabel',
    'redactNetUrl',
    'requestBlocksSettle',
    'scrubSecretText',
    'scrubSnapshotOutput',
    'shouldReadChildFrame',
    'splitKeyCombo',
  ]);
});


test('a requested frame world cannot fall back to the main world', async () => {
  const controller = new CdpController();
  const error = new Error('frame disappeared');
  const target = { tabId: 1 };
  controller.withSession = async (_tabId, run) => run(target);
  controller.sendCommand = async () => { throw error; };
  await assert.rejects(controller.scopeFor(target, { frameId: 'child' }), (err) => err === error);
  await assert.rejects(controller.scroll(1, { ref: 1, frameId: 'child' }), (err) => err === error);
  assert.deepEqual(await controller.readText(1, { ref: 1, frameId: 'child' }), { ok: false, reason: 'not_found' });
});

test('document and destination reads reject dialog outcomes', async () => {
  const controller = new CdpController();
  const target = { tabId: 1 };
  controller.session = { target, tabId: 1 };
  controller.scopeStrict = async () => { throw Object.assign(new Error('dialog'), { isDialogOpened: true }); };
  assert.equal(await controller.frameDocumentSource(1, { frameId: 'child' }), null);
  assert.equal(await controller.inspectRefDestination(1, { ref: 1, frameId: 'child' }), null);
});

test('a dialog closed during tab metadata lookup produces a page snapshot', async (t) => {
  const previousChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = previousChrome; });
  const controller = new CdpController();
  const target = { tabId: 1 };
  controller.session = { target, tabId: 1 };
  controller.pendingDialog = { type: 'alert', message: 'hello', tabId: 1 };
  globalThis.chrome = { tabs: { get: async () => {
    controller.pendingDialog = null;
    return { url: 'https://example.com/', title: 'Example' };
  } } };
  controller.captureSnapshot = async (_tabId, _target, discoverSiteTools) => ({ visibleText: 'page', discoverSiteTools });
  assert.deepEqual(await controller.dialogSnapshot(1, target, false), { visibleText: 'page', discoverSiteTools: false });
});

test('frame snapshot collection probes inaccessible blank frames without repeating readable ones', async () => {
  const controller = new CdpController();
  const target = { tabId: 1 };
  controller.sendCommand = async (_target, method, params) => {
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' }, childFrames: [
      { frame: { id: 'readable', url: 'about:blank' } }, { frame: { id: 'sandbox', url: 'about:blank' } },
    ] } };
    if (method === 'Page.createIsolatedWorld') return { executionContextId: params.frameId === 'readable' ? 1 : 2 };
    throw new Error(method);
  };
  controller.evaluate = async (_target, expression, { contextId }) => expression === 'Boolean(window.frameElement)' ? contextId === 1 : true;
  const visited = [];
  await controller.eachChildFrame(target, { probeBlanks: true, skipBlankVisit: true }, (_scope, meta) => { visited.push(meta.frameId); });
  assert.deepEqual(visited, ['sandbox']);
});


test('snapshot retry after context loss does not keep the old fingerprint or frame roles', async () => {
  const target = { tabId: 1 };
  const controller = new CdpController();
  controller.scopeFor = async () => ({ target, contextId: 1 });
  controller.evaluateScoped = async () => ({ url: 'https://example.com/', fingerprint: 'old', roleCandidateCount: 0 });
  let attempts = 0;
  controller.readDomSnapshot = async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('Execution context was destroyed');
    return { visibleText: 'new', interactiveElements: [] };
  };
  controller.collectChildFrames = async (_target, _snapshot, frameRoles) => { assert.equal(frameRoles.size, 0); };
  const snapshot = await controller.captureSnapshot(1, target, false);
  assert.equal(snapshot.visibleText, 'new');
  assert.equal(controller.cachedFingerprint, '');
  assert.equal(controller.cachedSnapshot, null);
});


test('drop upload cancellation after file verification never dispatches drag events', async () => {
  const controller = new CdpController();
  const aborter = new AbortController();
  const target = { tabId: 1 };
  const commands = [];
  controller.sendCommand = async (_target, method, params, _timeout, options) => {
    commands.push(method);
    if (method === 'DOM.setFileInputFiles') return {};
    if (method === 'Runtime.releaseObject') return {};
    assert.equal(options?.signal, aborter.signal);
    const declaration = params.functionDeclaration;
    if (declaration.includes("createElement('input')")) return { result: { objectId: 'temp' } };
    if (declaration.includes('uploadFilesReadable')) {
      aborter.abort();
      return { result: { value: { count: 1, allReadable: true } } };
    }
    throw new Error('must not dispatch the drop');
  };
  const result = await controller.uploadToDropTarget({ target }, 'drop-zone', ['/tmp/file.txt'], aborter.signal);
  assert.deepEqual(result, { ok: false, reason: 'aborted' });
  assert.deepEqual(commands, ['Runtime.callFunctionOn', 'DOM.setFileInputFiles', 'Runtime.callFunctionOn', 'Runtime.releaseObject']);
});

test('drop upload cancellation during dispatch preserves the outcome or reports an unverified drop', async () => {
  for (const response of [null, { accepted: true, count: 1, target: { id: 'drop-zone' } }]) {
    const controller = new CdpController();
    const aborter = new AbortController();
    const target = { tabId: 1 };
    controller.sendCommand = async (_target, method, params) => {
      if (method === 'DOM.setFileInputFiles' || method === 'Runtime.releaseObject') return {};
      const declaration = params.functionDeclaration;
      if (declaration.includes("createElement('input')")) return { result: { objectId: 'temp' } };
      if (declaration.includes('uploadFilesReadable')) return { result: { value: { count: 1, allReadable: true } } };
      aborter.abort();
      if (!response) throw Object.assign(new Error('CDP command aborted'), { isAborted: true });
      return { result: { value: response } };
    };
    const result = await controller.uploadToDropTarget({ target }, 'drop-zone', ['/tmp/file.txt'], aborter.signal);
    assert.equal(result.ok, Boolean(response));
    if (response) assert.equal(result.target.id, 'drop-zone');
    else assert.equal(result.reason, 'drop_unverified');
  }
});

test('drop upload does not dispatch unreadable or missing files', async () => {
  for (const [verification, reason] of [[{ count: 0, allReadable: true }, 'upload_not_applied'], [{ count: 1, allReadable: false }, 'file_not_found']]) {
    const controller = new CdpController();
    const target = { tabId: 1 };
    const commands = [];
    controller.sendCommand = async (_target, method, params) => {
      commands.push(method);
      if (method === 'DOM.setFileInputFiles' || method === 'Runtime.releaseObject') return {};
      const declaration = params.functionDeclaration;
      if (declaration.includes("createElement('input')")) return { result: { objectId: 'temp' } };
      if (declaration.includes('uploadFilesReadable')) return { result: { value: verification } };
      throw new Error('must not dispatch the drop');
    };
    assert.deepEqual(await controller.uploadToDropTarget({ target }, 'drop-zone', ['/tmp/file.txt']), { ok: false, reason });
    assert.deepEqual(commands, ['Runtime.callFunctionOn', 'DOM.setFileInputFiles', 'Runtime.callFunctionOn', 'Runtime.releaseObject']);
  }
});


test('point inspection looks up same-origin frames in attached OOPIF trees', async () => {
  const controller = new CdpController();
  const target = { tabId: 1 };
  controller.withSession = async (_tabId, run) => run(target);
  controller.modelPointToCss = () => ({ cssX: 10, cssY: 20 });
  controller.frameSessionsFor = () => new Map([['oopif', { type: 'iframe', frameId: 'external', sessionId: 'oopif' }]]);
  controller.childFrameTree = async (scopedTarget) => {
    assert.equal(scopedTarget.sessionId, 'oopif');
    return { frame: { id: 'external' }, childFrames: [{ frame: { id: 'nested' } }] };
  };
  const scopedCalls = [];
  controller.scopeFor = async (_target, options) => {
    scopedCalls.push(options);
    if (!options.sessionId) throw new Error('unknown frame');
    return { target: { tabId: 1, sessionId: options.sessionId }, contextId: 5 };
  };
  controller.sendCommand = async (scopedTarget, method) => {
    if (method === 'DOM.getNodeForLocation') return { backendNodeId: 20, frameId: 'nested' };
    assert.equal(scopedTarget.sessionId, 'oopif');
    return {};
  };
  await controller.inspectPoint(1, { x: 10, y: 20 });
  assert.equal(scopedCalls.length, 2);
  assert.equal(scopedCalls[1].frameId, 'nested');
  assert.equal(scopedCalls[1].sessionId, 'oopif');
});

test('point inspection preserves the frame error when no OOPIF tree is available', async () => {
  const controller = new CdpController();
  const target = { tabId: 1 };
  const error = new Error('unknown frame');
  const childSessions = ['oopif-a', 'oopif-b'];
  const queried = [];
  let sessionError;
  controller.withSession = async (_tabId, run) => {
    try {
      return await run(target);
    } catch (err) {
      sessionError = err;
      throw err;
    }
  };
  controller.modelPointToCss = () => ({ cssX: 10, cssY: 20 });
  controller.frameSessionsFor = () => new Map(childSessions.map((sessionId) => [
    sessionId, { type: 'iframe', frameId: sessionId, sessionId },
  ]));
  controller.childFrameTree = async (scopedTarget) => {
    queried.push(scopedTarget.sessionId);
    return null;
  };
  controller.scopeFor = async () => { throw error; };
  controller.sendCommand = async (_target, method) => {
    if (method === 'DOM.getNodeForLocation') return { backendNodeId: 20, frameId: 'nested' };
    assert.equal(method, 'Runtime.releaseObjectGroup');
    return {};
  };
  assert.equal(await controller.inspectPoint(1, { x: 10, y: 20 }), null);
  assert.equal(sessionError, error);
  assert.deepEqual(queried, childSessions);
});

test('collectChildFrames resets batchDeadline within totalDeadline after eachChildFrame expires its deadline', async () => {
  const controller = new CdpController();
  const target = { tabId: 1 };
  const makeSnapshot = () => ({
    url: 'https://example.com/',
    crossOriginFrames: [],
    viewport: {},
    interactiveElements: [],
  });
  let seenDeadline = null;
  controller.eachChildFrame = async (_target, options, visit) => {
    options.commandOptions.deadline = Date.now() - 1;
    const value = await visit(
      { target, contextId: 1, commandOptions: options.commandOptions },
      { frameId: 'child', sessionId: '', url: 'https://example.com/child', origin: 'https://example.com', label: 'https://example.com/child' },
      options.commandOptions,
      new Map(),
    );
    return { visited: 1, unread: [], uncertainBlankCount: 0, hasReadFailure: false, results: [{ value }], frameParents: new Map(), frameTreeUnavailable: false, capSkipped: [] };
  };
  controller.readSnapshotFrame = async (_target, job) => {
    seenDeadline = job.scope.commandOptions.deadline;
  };

  const beforeUncapped = Date.now();
  await controller.collectChildFrames(target, makeSnapshot());
  const afterUncapped = Date.now();
  assert.notEqual(seenDeadline, null);
  assert.ok(seenDeadline > beforeUncapped);
  assert.ok(seenDeadline <= afterUncapped + FRAME_READ_TIMEOUT_MS);

  seenDeadline = null;
  const beforeCapped = Date.now();
  const cappedDeadline = beforeCapped + 200;
  await controller.collectChildFrames(target, makeSnapshot(), null, { deadline: cappedDeadline });
  assert.notEqual(seenDeadline, null);
  assert.ok(seenDeadline > beforeCapped);
  assert.ok(seenDeadline <= cappedDeadline);
});

test('eachChildFrame defers blank probe budget deduction for unknown childSession URLs until resolved', async () => {
  const makeSessions = (count, initialUrl) => new Map(
    Array.from({ length: count }, (_, index) => [
      `s-${index}`,
      { type: 'iframe', sessionId: `s-${index}`, url: initialUrl },
    ]),
  );

  const nonBlankController = new CdpController();
  const target = { tabId: 1 };
  const nonBlankSessions = makeSessions(MAX_FRAME_PROBES, '');
  nonBlankController.frameSessionsFor = () => nonBlankSessions;
  nonBlankController.childFrameTree = async (scopedTarget) => ({
    frame: { id: `f-${scopedTarget.sessionId}`, url: `https://other.example/${scopedTarget.sessionId}` },
  });
  nonBlankController.sendCommand = async (_target, method, params) => {
    if (method === 'Page.getFrameTree') {
      return {
        frameTree: {
          frame: { id: 'main' },
          childFrames: [{ frame: { id: 'real-blank', url: 'about:blank' } }],
        },
      };
    }
    if (method === 'Page.createIsolatedWorld') return { executionContextId: params.frameId === 'real-blank' ? 9 : 1 };
    throw new Error(method);
  };
  nonBlankController.evaluate = async () => true;
  const visited = [];
  await nonBlankController.eachChildFrame(target, {
    filter: (url) => url.startsWith('https://allowed.example/'),
    probeBlanks: true,
    concurrency: 1,
  }, (_scope, meta) => {
    visited.push(meta.frameId || meta.sessionId);
  });
  assert.deepEqual(visited, ['real-blank']);

  const blankController = new CdpController();
  const blankSessions = makeSessions(MAX_FRAME_PROBES + 1, 'about:blank');
  blankController.frameSessionsFor = () => blankSessions;
  blankController.childFrameTree = async (scopedTarget) => ({
    frame: { id: `f-${scopedTarget.sessionId}`, url: 'about:blank' },
  });
  blankController.sendCommand = async (_target, method) => {
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' }, childFrames: [] } };
    throw new Error(method);
  };
  let blankChecks = 0;
  blankController.evaluate = async () => {
    blankChecks += 1;
    return false;
  };
  const blankOutcome = await blankController.eachChildFrame(target, {
    filter: (url) => url.startsWith('https://allowed.example/'),
    probeBlanks: true,
    skipBlankVisit: true,
    concurrency: 1,
  }, () => {
    throw new Error('empty blank frames should not be visited');
  });
  assert.equal(blankChecks, MAX_FRAME_PROBES);
  assert.equal(blankOutcome.uncertainBlankCount, 1);
});

test('extractTable and findSearch inject stored secrets only in isolated worlds and still mask main-world results', async () => {
  const secret = 'vault-isolated-only-secret-98765';
  const shortSecret = 'ab12x';
  for (const contextId of [1, undefined]) {
    const controller = new CdpController();
    const target = { tabId: 1 };
    const scripts = [];
    controller.withSession = async (_tabId, work) => work(target);
    controller.storedSecretsByTab.set(1, new Map([[secret, 'secret']]));
    controller.storedSecretValuesForTab = () => [secret, shortSecret];
    controller.scopeFor = async () => ({ target, ...(contextId ? { contextId } : {}) });
    controller.frameUrlForScope = async () => 'https://example.com/';
    controller.findInChildFrames = async () => null;

    controller.evaluateScoped = async (_target, _options, script, scope) => {
      scripts.push(typeof script === 'function' ? await script(scope, 'https://example.com/') : script);
      return {
        ok: true,
        source: 'page',
        paging: { total: 1, digest: '00000000' },
        table: {
          headers: ['Name'],
          rows: [[`user ${secret}`]],
          bounded: true,
          coverage: {
            declaredRows: 5,
            declaredColumns: 1,
            rowIndices: [2],
            renderedOnly: true,
            missingColumns: false,
            missingRows: true,
          },
        },
      };
    };
    const tableResult = await controller.extractTable(1, { format: 'tsv' });
    assert.equal(tableResult.ok, true);
    assert.ok(!tableResult.detail.includes(secret));
    assert.ok(tableResult.detail.includes('(filled, 32 chars)'));
    assert.ok(tableResult.detail.includes('declared_rows=5 rowindex=2-2 declared_columns=1 coverage=rendered_only warning=rendered_rows_only clipped=cells'));
    assert.equal(scripts[0].includes(secret), Boolean(contextId));

    scripts.length = 0;
    controller.evaluateScoped = async (_target, _options, script, scope) => {
      scripts.push(typeof script === 'function' ? await script(scope, 'https://example.com/') : script);
      return {
        ok: true,
        searchable: true,
        template: `https://example.com/search/${secret}/prefix${shortSecret}suffix?q={query}`,
        templateFrom: 'form',
        fields: [],
        toggles: [],
        links: [{ ref: 1, text: `Search ${secret} prefix${shortSecret}suffix`, href: `https://example.com/${secret}` }],
      };
    };
    const searchResult = await controller.findSearch(1);
    assert.equal(searchResult.ok, true);
    assert.ok(!searchResult.detail.includes(secret));
    assert.ok(!searchResult.detail.includes(shortSecret));
    assert.ok(searchResult.detail.includes('(filled, 32 chars)'));
    assert.equal(scripts[0].includes(secret), Boolean(contextId));
  }
});
