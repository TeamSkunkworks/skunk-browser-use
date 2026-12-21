import assert from 'node:assert/strict';
import test from 'node:test';
import { CdpController } from '../extension/agent/cdp/cdp-controller.js';

test('network responses stay with their request IDs', async (t) => {
  const previousChrome = globalThis.chrome;
  let listener;
  globalThis.chrome = {
    runtime: {},
    debugger: {
      attach: async () => {},
      detach: async () => {},
      sendCommand: (_target, _method, _params, cb) => cb({}),
      onEvent: {
        addListener(fn) { listener = fn; },
        removeListener() { listener = null; },
      },
    },
  };
  const controller = new CdpController();
  try {
    await controller.beginSession(4);
    const emit = (method, params) => listener({ tabId: 4 }, `Network.${method}`, params);
    const start = (requestId, query) => emit('requestWillBeSent', {
      requestId, type: 'Fetch',
      request: { method: 'GET', url: `https://example.com/api/item?${query}` },
    });
    const respond = (requestId, status) => emit('responseReceived', {
      requestId, response: { url: 'https://example.com/api/item?private=value', status },
    });
    for (const order of [[0, 1], [1, 0]]) {
      await t.test(`concurrent responses in order ${order}`, () => {
        const offset = controller.networkLogs.length;
        start('ok', 'id=1');
        start('error', 'id=2');
        for (const index of order) respond(['ok', 'error'][index], [200, 500][index]);
        assert.deepEqual(controller.networkLogs.slice(offset).map(({ method, url, status }) => ({ method, url, status })), [
          { method: 'GET', url: 'https://example.com/api/item', status: 200 },
          { method: 'GET', url: 'https://example.com/api/item', status: 500 },
        ]);
        emit('loadingFinished', { requestId: 'ok' });
        emit('loadingFinished', { requestId: 'error' });
      });
    }
    await t.test('redirect response status and target stay on the redirecting row', () => {
      emit('requestWillBeSent', {
        requestId: 'redir', type: 'Document',
        request: { method: 'GET', url: 'https://example.com/redir?token=x' },
      });
      const first = controller.networkLogs.at(-1);
      emit('requestWillBeSent', {
        requestId: 'redir', type: 'Document',
        request: { method: 'GET', url: 'https://example.com/landing?token=x' },
        redirectResponse: { url: 'https://example.com/redir?token=x', status: 302 },
      });
      respond('redir', 200);
      assert.equal(first.status, 302);
      assert.equal(first.redirectTo, 'https://example.com/landing');
      assert.equal(controller.networkDetail().split('\n').at(-2), 'GET 302 https://example.com/redir → https://example.com/landing');
      emit('loadingFinished', { requestId: 'redir' });
    });
    await t.test('untracked response does not overwrite a pending request', () => {
      start('pending', 'id=pending');
      const pending = controller.networkLogs.at(-1);
      respond('unknown', 404);
      assert.equal(pending.status, '');
      assert.deepEqual(controller.networkLogs.at(-1), {
        method: '', url: 'https://example.com/api/item', status: 404,
      });
      respond('pending', 201);
      assert.equal(pending.status, 201);
      emit('loadingFinished', { requestId: 'pending' });
    });
    await t.test('sequential polling keeps each completed status', () => {
      const offset = controller.networkLogs.length;
      for (const status of [200, 503, 204]) {
        start('poll', 'id=poll');
        respond('poll', status);
        emit('loadingFinished', { requestId: 'poll' });
      }
      assert.deepEqual(controller.networkLogs.slice(offset).map((row) => row.status), [200, 503, 204]);
      assert.equal(controller.pendingRequests.size, 0);
    });
    await t.test('failure updates a retained request without adding a duplicate', () => {
      start('failed', 'secret=value');
      const count = controller.networkLogs.length;
      emit('loadingFailed', { requestId: 'failed', errorText: 'net::ERR_CONNECTION_RESET' });
      assert.equal(controller.networkLogs.length, count);
      assert.deepEqual(controller.networkLogs.at(-1), {
        method: 'GET', url: 'https://example.com/api/item', status: 'net::ERR_CONNECTION_RESET',
      });
      assert.equal(controller.pendingRequests.size, 0);
    });
    for (const outcome of ['response', 'failure']) {
      await t.test(`${outcome} remains visible after its request is evicted`, () => {
        start('slow', 'secret=slow');
        const evicted = controller.networkLogs.at(-1);
        for (let index = 0; index < 85; index++) {
          start(`later-${index}`, `id=${index}`);
          emit('loadingFinished', { requestId: `later-${index}` });
        }
        assert.equal(controller.networkLogs.includes(evicted), false);
        const retained = controller.networkLogs.slice(1).map((row) => ({ ...row }));
        const status = outcome === 'response' ? 200 : 'net::ERR_CONNECTION_RESET';
        if (outcome === 'response') respond('slow', status);
        else emit('loadingFailed', { requestId: 'slow', errorText: status });
        assert.equal(controller.networkLogs.length, 80);
        assert.deepEqual(controller.networkLogs.slice(0, -1), retained);
        assert.deepEqual(controller.networkLogs.at(-1), {
          method: outcome === 'response' ? '' : 'ERR', url: 'https://example.com/api/item', status,
        });
        assert.ok(controller.networkDetail().includes(`${status} https://example.com/api/item`));
        emit('loadingFinished', { requestId: 'slow' });
        assert.equal(controller.pendingRequests.size, 0);
      });
    }
    await t.test('late events from the previous document cannot restore its network rows', () => {
      const navigate = (loaderId, source = { tabId: 4 }) => {
        listener(source, 'Page.frameNavigated', { frame: { id: 'main', loaderId } });
      };
      navigate('doc-a');
      start('old-response', 'doc=a');
      start('old-failure', 'doc=a');
      emit('requestWillBeSent', {
        requestId: 'navigation', loaderId: 'doc-b', type: 'Document',
        request: { method: 'GET', url: 'https://example.com/page-b' },
      });
      navigate('doc-b');
      emit('responseReceived', {
        requestId: 'old-response', loaderId: 'doc-a',
        response: { url: 'https://example.com/api/item', status: 200 },
      });
      controller.lastNetAt = 0;
      emit('loadingFailed', { requestId: 'old-failure', errorText: 'net::ERR_ABORTED' });
      assert.equal(controller.lastNetAt, 0);
      navigate('child-doc', { tabId: 4, sessionId: 'iframe' });
      emit('responseReceived', {
        requestId: 'navigation', loaderId: 'doc-b',
        response: { url: 'https://example.com/page-b', status: 200 },
      });

      assert.equal(controller.networkDetail(), 'GET 200 https://example.com/page-b');
      assert.equal(controller.blockingRequestCount(), 1);
      emit('loadingFinished', { requestId: 'navigation' });
      assert.equal(controller.blockingRequestCount(), 0);
    });
    await t.test('a late failure from document A does not enter document C after A → B → C', () => {
      const navigate = (loaderId) => {
        listener({ tabId: 4 }, 'Page.frameNavigated', { frame: { id: 'main', loaderId } });
      };
      navigate('sequence-a');
      emit('requestWillBeSent', {
        requestId: 'a-fetch', loaderId: 'sequence-a', type: 'Fetch',
        request: { method: 'GET', url: 'https://example.com/api/item' },
      });
      navigate('sequence-b');
      emit('requestWillBeSent', {
        requestId: 'c-navigation', loaderId: 'sequence-c', type: 'Document',
        request: { method: 'GET', url: 'https://example.com/page-c' },
      });
      navigate('sequence-c');
      emit('responseReceived', {
        requestId: 'c-navigation', loaderId: 'sequence-c',
        response: { url: 'https://example.com/page-c', status: 200 },
      });
      emit('loadingFinished', { requestId: 'c-navigation' });
      emit('loadingFailed', { requestId: 'a-fetch', errorText: 'net::ERR_ABORTED' });

      assert.equal(controller.networkDetail(), 'GET 200 https://example.com/page-c');
    });
    await t.test('untracked completions still update network activity after navigation', () => {
      listener({ tabId: 4 }, 'Page.frameNavigated', { frame: { id: 'main', loaderId: 'doc-c' } });
      controller.lastNetAt = 0;
      emit('loadingFinished', { requestId: 'untracked-success' });
      assert.ok(controller.lastNetAt > 0);
      assert.equal(controller.networkDetail(), '(empty)');

      controller.lastNetAt = 0;
      emit('loadingFailed', { requestId: 'untracked-failure', errorText: 'net::ERR_CONNECTION_RESET' });
      assert.deepEqual(controller.networkLogs, [{ method: 'ERR', url: '', status: 'net::ERR_CONNECTION_RESET' }]);
      assert.ok(controller.lastNetAt > 0);
    });
    await t.test('redirect of a discarded request after navigation is ignored', () => {
      listener({ tabId: 4 }, 'Page.frameNavigated', { frame: { id: 'main', loaderId: 'doc-redir-a' } });
      emit('requestWillBeSent', {
        requestId: 'old-redir', loaderId: 'doc-redir-a', type: 'Fetch',
        request: { method: 'GET', url: 'https://example.com/old-start' },
      });
      assert.equal(controller.blockingRequestCount(), 1);
      listener({ tabId: 4 }, 'Page.frameNavigated', { frame: { id: 'main', loaderId: 'doc-redir-b' } });
      assert.equal(controller.blockingRequestCount(), 0);
      assert.equal(controller.networkDetail(), '(empty)');

      emit('requestWillBeSent', {
        requestId: 'old-redir', loaderId: 'doc-redir-a', type: 'Fetch',
        request: { method: 'GET', url: 'https://example.com/old-hop' },
        redirectResponse: { url: 'https://example.com/old-start', status: 302 },
      });
      assert.equal(controller.networkDetail(), '(empty)');
      assert.equal(controller.blockingRequestCount(), 0);
      assert.equal(controller.pendingRequests.size, 0);
      assert.equal(controller.inflight, 0);

      emit('loadingFinished', { requestId: 'old-redir' });
      assert.equal(controller.discardedRequestIds.has('old-redir'), false);
    });
    await t.test('navigations bound stale requests while still suppressing recent late failures', () => {
      const navigate = (loaderId) => listener({ tabId: 4 }, 'Page.frameNavigated', {
        frame: { id: 'main', loaderId },
      });
      for (let batch = 0; batch < 6; batch++) {
        navigate(`batch-${batch}`);
        for (let item = 0; item < 256; item++) start(`stale-${batch}-${item}`, 'pending');
      }
      navigate('bounded');
      assert.ok(controller.discardedRequestIds.size <= 1024);
      assert.equal(controller.inflight, 0);
      assert.equal(controller.discardedRequestIds.has('stale-0-0'), false);
      assert.equal(controller.discardedRequestIds.has('stale-5-255'), true);

      emit('loadingFailed', { requestId: 'stale-5-255', errorText: 'net::ERR_ABORTED' });
      assert.equal(controller.networkDetail(), '(empty)');
      assert.equal(controller.discardedRequestIds.has('stale-5-255'), false);
      start('stale-5-255', 'new');
      assert.equal(controller.inflight, 1);
      emit('loadingFinished', { requestId: 'stale-5-255' });
    });
    await t.test('discarded child request IDs are cleaned on detach without removing other sessions', () => {
      const root = { tabId: 4 };
      const attach = (sessionId) => listener(root, 'Target.attachedToTarget', {
        sessionId, targetInfo: { type: 'iframe', targetId: `frame-${sessionId}` },
      });
      const startChild = (sessionId, requestId, type) => listener(
        { ...root, sessionId }, 'Network.requestWillBeSent', {
          requestId, type, request: { url: 'https://example.com/frame/image' },
        },
      );
      attach('first-child');
      attach('second-child');
      startChild('first-child', 'ignored', 'Image');
      startChild('second-child', 'ignored', 'Image');
      assert.equal(controller.discardedRequestIds.has('first-child:ignored'), true);

      listener(root, 'Target.detachedFromTarget', { sessionId: 'first-child' });
      assert.equal(controller.discardedRequestIds.has('first-child:ignored'), false);
      assert.equal(controller.discardedRequestIds.has('second-child:ignored'), true);
      attach('first-child');
      startChild('first-child', 'ignored', 'Fetch');
      assert.equal(controller.inflight, 1);
      listener(root, 'Target.detachedFromTarget', { sessionId: 'first-child' });
      listener(root, 'Target.detachedFromTarget', { sessionId: 'second-child' });
    });
    await t.test('renderer crash releases discarded request IDs', () => {
      const source = { tabId: 4 };
      start('before-crash', 'pending');
      listener(source, 'Page.frameNavigated', { frame: { id: 'main', loaderId: 'before-crash' } });
      assert.equal(controller.discardedRequestIds.has('before-crash'), true);
      listener(source, 'Inspector.targetCrashed', {});
      assert.equal(controller.discardedRequestIds.size, 0);
      listener(source, 'Inspector.targetReloadedAfterCrash', {});
    });
    await t.test('untracked response after navigation is recorded only for the current loaderId', () => {
      listener({ tabId: 4 }, 'Page.frameNavigated', { frame: { id: 'main', loaderId: 'doc-d' } });
      emit('responseReceived', {
        requestId: 'untracked-other', loaderId: 'doc-other',
        response: { url: 'https://example.com/other.js', status: 200 },
      });
      emit('responseReceived', {
        requestId: 'untracked-empty', loaderId: '',
        response: { url: 'https://example.com/empty.js', status: 200 },
      });
      assert.equal(controller.networkDetail(), '(empty)');

      emit('responseReceived', {
        requestId: 'untracked-current', loaderId: 'doc-d',
        response: { url: 'https://example.com/current.js', status: 200 },
      });
      assert.equal(controller.networkDetail(), '200 https://example.com/current.js');
    });
  } finally {
    await controller.endSession();
    globalThis.chrome = previousChrome;
  }
});
