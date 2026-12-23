import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BridgeClient } from '../extension/connection/bridge-client.js';
import { t as translate } from '../extension/shared/i18n.js';

function createHarness(t, { queryTimeoutMs = 100, statusTimeoutMs = 50, onSend, onClose } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = [];
  let socket;
  const originalWebSocket = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = originalWebSocket; });
  globalThis.WebSocket = class {
    constructor() {
      this.readyState = 1;
      socket = this;
      queueMicrotask(() => this.onopen());
    }
    static OPEN = 1;
    send(raw) {
      const msg = JSON.parse(raw);
      if (onSend) onSend(msg, socket);
      sent.push(msg);
    }
    close() {
      if (onClose) onClose(this);
    }
  };
  const client = new BridgeClient({ queryTimeoutMs, statusTimeoutMs });
  return {
    client,
    sent,
    getSocket: () => socket,
  };
}

function spyAbortSignal(controller) {
  const signal = controller.signal;
  const added = [];
  const removed = [];
  const origAdd = signal.addEventListener.bind(signal);
  const origRemove = signal.removeEventListener.bind(signal);
  signal.addEventListener = (type, listener, options) => {
    added.push({ type, listener, options });
    return origAdd(type, listener, options);
  };
  signal.removeEventListener = (type, listener, options) => {
    removed.push({ type, listener, options });
    return origRemove(type, listener, options);
  };
  return { signal, added, removed };
}

test('createRequestId prefixes and formats match status_, req_, local_, and stop_', async (t) => {
  const { client, sent, getSocket } = createHarness(t);
  await client.connect();

  const statusPromise = client.checkStatus();
  const statusMsg = sent.at(-1);
  assert.match(statusMsg.id, /^status_\d+_[a-z0-9]{1,5}$/);
  getSocket().onmessage({ data: JSON.stringify({ type: 'status_result', id: statusMsg.id, installed: true }) });
  await statusPromise;

  const queryPromise = client.queryAction({ goal: 'check' });
  const queryMsg = sent.at(-1);
  assert.match(queryMsg.id, /^req_\d+_[a-z0-9]{1,5}$/);
  getSocket().onmessage({ data: JSON.stringify({ type: 'action_result', id: queryMsg.id, success: true }) });
  const queryResult = await queryPromise;
  assert.equal(queryResult.connectionGeneration, client.connectionGeneration);

  const localPromise = client.runLocalAction({ action: 'read' }, 'tab', 'run-1');
  const localMsg = sent.at(-1);
  assert.match(localMsg.id, /^local_\d+_[a-z0-9]{1,5}$/);
  getSocket().onmessage({ data: JSON.stringify({ type: 'local_result', id: localMsg.id, ok: true }) });
  await localPromise;

  client.stop();
  const stopMsg = sent.at(-1);
  assert.equal(stopMsg.type, 'stop');
  assert.match(stopMsg.id, /^stop_\d+_[a-z0-9]{1,5}$/);
  assert.equal(client.pendingRequests.size, 0);
});

test('queryAction sends stop before settling on timeout and cleans up abort listeners', async (t) => {
  const events = [];
  const { client } = createHarness(t, {
    queryTimeoutMs: 100,
    onSend: (msg) => {
      if (msg.type === 'stop') events.push('send:stop');
    },
  });
  await client.connect();

  const origDelete = client.pendingRequests.delete.bind(client.pendingRequests);
  client.pendingRequests.delete = (id) => {
    events.push('delete');
    return origDelete(id);
  };

  const controller = new AbortController();
  const { signal, added, removed } = spyAbortSignal(controller);

  const query = client.queryAction({ goal: 'slow' }, { signal });
  t.mock.timers.tick(100);
  await assert.rejects(query, Error);

  assert.deepEqual(events, ['send:stop', 'delete']);
  assert.equal(client.pendingRequests.size, 0);
  assert.equal(added.length, 1);
  assert.equal(removed.length, 1);
  assert.equal(removed[0].listener, added[0].listener);

  controller.abort('late');
  assert.deepEqual(events, ['send:stop', 'delete']);
});

test('queryAction remembers aborted query and sends abort_query before settling on abort', async (t) => {
  const events = [];
  const { client, sent } = createHarness(t, {
    queryTimeoutMs: 100,
    onSend: (msg) => {
      if (msg.type === 'abort_query' || msg.type === 'stop') events.push(`send:${msg.type}`);
    },
  });
  await client.connect();

  const origDelete = client.pendingRequests.delete.bind(client.pendingRequests);
  client.pendingRequests.delete = (id) => {
    events.push('delete');
    return origDelete(id);
  };
  const origAbortedSet = client.abortedQueries.set.bind(client.abortedQueries);
  client.abortedQueries.set = (id, entry) => {
    events.push('remember-aborted');
    return origAbortedSet(id, entry);
  };

  const controller = new AbortController();
  const { signal, added, removed } = spyAbortSignal(controller);

  const query = client.queryAction({ goal: 'cancel me', runId: 'run-42' }, {
    signal,
    onAbortedResult: () => {},
  });
  controller.abort('user_cancelled');
  await assert.rejects(query, { name: 'AbortError', aborted: true, reason: 'user_cancelled' });

  assert.deepEqual(events, ['remember-aborted', 'send:abort_query', 'delete']);
  assert.equal(client.pendingRequests.size, 0);
  assert.equal(added.length, 1);
  assert.equal(removed.length, 1);
  assert.equal(removed[0].listener, added[0].listener);

  t.mock.timers.tick(500);
  assert.equal(sent.some((msg) => msg.type === 'stop'), false);
});

test('runLocalAction settles before sending abort_local on timeout and on abort', async (t) => {
  const events = [];
  const { client, sent } = createHarness(t, {
    queryTimeoutMs: 100,
    onSend: (msg) => {
      if (msg.type === 'abort_local') events.push('send:abort_local');
    },
  });
  await client.connect();

  const origDelete = client.pendingRequests.delete.bind(client.pendingRequests);
  client.pendingRequests.delete = (id) => {
    events.push('delete');
    return origDelete(id);
  };

  const timeoutController = new AbortController();
  const timeoutSpy = spyAbortSignal(timeoutController);
  const timedOut = client.runLocalAction({ action: 'read' }, 'tab', 'run-1', { signal: timeoutSpy.signal });
  t.mock.timers.tick(100);
  await assert.rejects(timedOut, Error);
  assert.deepEqual(events, ['delete', 'send:abort_local']);
  assert.equal(timeoutSpy.removed.length, 1);
  assert.equal(timeoutSpy.removed[0].listener, timeoutSpy.added[0].listener);

  events.length = 0;
  const abortController = new AbortController();
  const abortSpy = spyAbortSignal(abortController);
  const aborted = client.runLocalAction({ action: 'read' }, 'tab', 'run-2', { signal: abortSpy.signal });
  abortController.abort('user_cancelled');
  await assert.rejects(aborted, { name: 'AbortError', aborted: true, reason: 'user_cancelled' });
  assert.deepEqual(events, ['delete', 'send:abort_local']);
  assert.equal(abortSpy.removed.length, 1);
  assert.equal(abortSpy.removed[0].listener, abortSpy.added[0].listener);

  const countBeforeTick = sent.filter((msg) => msg.type === 'abort_local').length;
  t.mock.timers.tick(500);
  assert.equal(sent.filter((msg) => msg.type === 'abort_local').length, countBeforeTick);

  events.length = 0;
  const stoppedController = new AbortController();
  const stopped = client.runLocalAction({ action: 'read' }, 'tab', 'run-3', { signal: stoppedController.signal });
  stoppedController.abort('stopped');
  await assert.rejects(stopped, { name: 'AbortError', aborted: true, reason: 'stopped' });
  assert.deepEqual(events, ['delete']);
  assert.equal(client.pendingRequests.size, 0);
});

test('synchronous ws.send throws clean up timers, abort listeners, and pendingRequests', async (t) => {
  let shouldThrow = false;
  const { client, sent } = createHarness(t, {
    queryTimeoutMs: 100,
    statusTimeoutMs: 50,
    onSend: () => {
      if (shouldThrow) throw new Error('socket send failed');
    },
  });
  await client.connect();
  shouldThrow = true;

  await assert.rejects(client.checkStatus(), /socket send failed/);
  assert.equal(client.pendingRequests.size, 0);

  const queryController = new AbortController();
  const querySpy = spyAbortSignal(queryController);
  let onSentCalled = false;
  await assert.rejects(
    client.queryAction({ goal: 'fail send' }, { signal: querySpy.signal, onSent: () => { onSentCalled = true; } }),
    /socket send failed/,
  );
  assert.equal(onSentCalled, false);
  assert.equal(client.pendingRequests.size, 0);
  assert.equal(querySpy.added.length, 1);
  assert.equal(querySpy.removed.length, 1);
  assert.equal(querySpy.removed[0].listener, querySpy.added[0].listener);

  const localController = new AbortController();
  const localSpy = spyAbortSignal(localController);
  await assert.rejects(
    client.runLocalAction({ action: 'read' }, 'tab', 'run-err', { signal: localSpy.signal }),
    /socket send failed/,
  );
  assert.equal(client.pendingRequests.size, 0);
  assert.equal(localSpy.added.length, 1);
  assert.equal(localSpy.removed.length, 1);
  assert.equal(localSpy.removed[0].listener, localSpy.added[0].listener);

  shouldThrow = false;
  const sentBeforeTick = sent.length;
  t.mock.timers.tick(500);
  assert.equal(sent.length, sentBeforeTick);
});

test('double settlement ignores subsequent resolve, reject, timeout, and abort', async (t) => {
  const { client, sent } = createHarness(t, { queryTimeoutMs: 100, statusTimeoutMs: 50 });
  await client.connect();

  const statusPromise = client.checkStatus();
  const statusId = sent.at(-1).id;
  const statusHandler = client.pendingRequests.get(statusId);
  statusHandler.resolve({ installed: true });
  statusHandler.resolve({ installed: false });
  statusHandler.reject(new Error('late error'));
  assert.deepEqual(await statusPromise, { installed: true });
  assert.equal(client.pendingRequests.size, 0);

  const queryController = new AbortController();
  const querySpy = spyAbortSignal(queryController);
  const queryPromise = client.queryAction({ goal: 'once' }, { signal: querySpy.signal });
  const queryId = sent.at(-1).id;
  const queryHandler = client.pendingRequests.get(queryId);
  queryHandler.resolve({ success: true, step: 1 });
  queryHandler.resolve({ success: false, step: 2 });
  queryHandler.reject(new Error('late error'));
  const queryResult = await queryPromise;
  assert.equal(queryResult.success, true);
  assert.equal(queryResult.step, 1);
  assert.equal(queryResult.connectionGeneration, client.connectionGeneration);
  assert.equal(querySpy.removed.length, 1);

  const localController = new AbortController();
  const localSpy = spyAbortSignal(localController);
  const localPromise = client.runLocalAction({ action: 'read' }, 'tab', 'run-once', { signal: localSpy.signal });
  const localId = sent.at(-1).id;
  const localHandler = client.pendingRequests.get(localId);
  localHandler.resolve({ ok: true });
  localHandler.reject(new Error('late local error'));
  assert.deepEqual(await localPromise, { ok: true });
  assert.equal(localSpy.removed.length, 1);

  const sentCount = sent.length;
  queryController.abort('late');
  localController.abort('late');
  t.mock.timers.tick(500);
  assert.equal(sent.length, sentCount);
  assert.equal(client.pendingRequests.size, 0);
});

test('pre-aborted signals reject immediately without sending or registering pending requests', async (t) => {
  const { client, sent } = createHarness(t);
  await client.connect();
  const sentBefore = sent.length;

  const controller = new AbortController();
  controller.abort('already_aborted');

  await assert.rejects(
    client.queryAction({ goal: 'skip' }, { signal: controller.signal }),
    { name: 'AbortError', aborted: true, reason: 'already_aborted' },
  );
  await assert.rejects(
    client.runLocalAction({ action: 'read' }, 'tab', 'run-skip', { signal: controller.signal }),
    { name: 'AbortError', aborted: true, reason: 'already_aborted' },
  );

  assert.equal(sent.length, sentBefore);
  assert.equal(client.pendingRequests.size, 0);
});

test('resetSocket detaches handlers before closing safely, clears abortedQueries, and rejects pending requests with reset error', async (t) => {
  let closeCalls = 0;
  let handlersAtClose = null;
  const { client, getSocket } = createHarness(t, {
    onClose: (ws) => {
      closeCalls += 1;
      handlersAtClose = {
        onopen: ws.onopen,
        onerror: ws.onerror,
        onclose: ws.onclose,
        onmessage: ws.onmessage,
      };
      throw new Error('close failed');
    },
  });
  await client.connect();
  const socket = getSocket();

  const controller = new AbortController();
  let abortedCallbackCalled = false;
  const abortedQuery = client.queryAction({ goal: 'abort before reset' }, {
    signal: controller.signal,
    onAbortedResult: () => { abortedCallbackCalled = true; },
  });
  controller.abort('stopped');
  await assert.rejects(abortedQuery, { name: 'AbortError' });
  assert.equal(client.abortedQueries.size, 1);

  const statusPromise = client.checkStatus();
  const queryPromise = client.queryAction({ goal: 'pending during reset' });
  assert.equal(client.pendingRequests.size, 2);

  let mcpDisconnectCalls = 0;
  client.onMcpDisconnect = () => { mcpDisconnectCalls += 1; };

  client.resetSocket();

  assert.equal(closeCalls, 1);
  assert.deepEqual(handlersAtClose, {
    onopen: null,
    onerror: null,
    onclose: null,
    onmessage: null,
  });
  assert.equal(socket.onopen, null);
  assert.equal(socket.onerror, null);
  assert.equal(socket.onclose, null);
  assert.equal(socket.onmessage, null);
  assert.equal(client.ws, null);
  assert.equal(client.isConnected, false);
  assert.equal(mcpDisconnectCalls, 1);
  assert.equal(client.pendingRequests.size, 0);
  assert.equal(client.abortedQueries.size, 0);

  const statusError = await statusPromise.then(() => null, (err) => err);
  const queryError = await queryPromise.then(() => null, (err) => err);
  assert.ok(statusError instanceof Error);
  assert.ok(queryError instanceof Error);
  assert.notEqual(statusError, queryError);
  assert.equal(statusError.message, translate('bridge.error.reset'));
  assert.equal(queryError.message, translate('bridge.error.reset'));
  assert.equal(abortedCallbackCalled, false);
});

test('socket.onclose clears abortedQueries and rejects pending requests with disconnect error', async (t) => {
  const { client, getSocket } = createHarness(t);
  await client.connect();
  const socket = getSocket();

  const controller = new AbortController();
  let abortedCallbackCalled = false;
  const abortedQuery = client.queryAction({ goal: 'abort before close' }, {
    signal: controller.signal,
    onAbortedResult: () => { abortedCallbackCalled = true; },
  });
  controller.abort('stopped');
  await assert.rejects(abortedQuery, { name: 'AbortError' });
  assert.equal(client.abortedQueries.size, 1);

  const statusPromise = client.checkStatus();
  const queryPromise = client.queryAction({ goal: 'pending during close' });
  assert.equal(client.pendingRequests.size, 2);

  socket.onclose();

  assert.equal(client.isConnected, false);
  assert.equal(client.pendingRequests.size, 0);
  assert.equal(client.abortedQueries.size, 0);

  const statusError = await statusPromise.then(() => null, (err) => err);
  const queryError = await queryPromise.then(() => null, (err) => err);
  assert.ok(statusError instanceof Error);
  assert.ok(queryError instanceof Error);
  assert.notEqual(statusError, queryError);
  assert.equal(statusError.message, translate('bridge.error.disconnected'));
  assert.equal(queryError.message, translate('bridge.error.disconnected'));
  assert.equal(abortedCallbackCalled, false);
});
