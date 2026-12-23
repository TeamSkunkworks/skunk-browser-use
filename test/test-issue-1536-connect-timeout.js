import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BridgeClient } from '../extension/connection/bridge-client.js';
import { t as translate } from '../extension/shared/i18n.js';

test('connect times out when socket emits no events, rejects all waiters, and ignores late events', async (context) => {
  const sockets = [];
  const originalWebSocket = globalThis.WebSocket;
  context.after(() => { globalThis.WebSocket = originalWebSocket; });

  globalThis.WebSocket = class {
    static OPEN = 1;
    readyState = 0;
    closed = false;
    constructor() { sockets.push(this); }
    send() {}
    close() {
      this.closed = true;
      this.readyState = 3;
    }
    open() {
      this.readyState = 1;
      this.onopen?.();
    }
  };

  const client = new BridgeClient({ token: 'test-token', connectTimeoutMs: 25 });
  const first = client.connect();
  const second = client.connect();
  assert.equal(first, second);
  assert.equal(sockets.length, 1);

  const staleOnOpen = sockets[0].onopen;
  const staleOnClose = sockets[0].onclose;

  await assert.rejects(first, /연결 시간 초과/);
  await assert.rejects(second, /연결 시간 초과/);
  assert.equal(sockets[0].closed, true);
  assert.equal(client.isConnected, false);

  const reconnect = client.connect();
  assert.equal(sockets.length, 2);
  sockets[1].open();
  assert.equal(await reconnect, true);
  assert.equal(client.isConnected, true);

  staleOnClose?.();
  assert.equal(client.isConnected, true);
  staleOnOpen?.();
  assert.equal(client.isConnected, true);
});

test('connect timeout clears ws and detaches all handlers before closing safely', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let socket = null;
  let closeCalls = 0;
  let handlersAtClose = null;
  let wsAtClose;
  let client;
  const originalWebSocket = globalThis.WebSocket;
  context.after(() => { globalThis.WebSocket = originalWebSocket; });

  globalThis.WebSocket = class {
    static OPEN = 1;
    readyState = 0;
    constructor() { socket = this; }
    send() {}
    close() {
      closeCalls += 1;
      wsAtClose = client.ws;
      handlersAtClose = {
        onopen: this.onopen,
        onerror: this.onerror,
        onclose: this.onclose,
        onmessage: this.onmessage,
      };
      throw new Error('close failed');
    }
  };

  client = new BridgeClient({ token: 'test-token', connectTimeoutMs: 25 });
  const pendingConnect = client.connect();
  assert.ok(socket);
  assert.equal(typeof socket.onopen, 'function');
  assert.equal(typeof socket.onerror, 'function');
  assert.equal(typeof socket.onclose, 'function');
  assert.equal(typeof socket.onmessage, 'function');

  context.mock.timers.tick(25);
  await assert.rejects(
    pendingConnect,
    (err) => err instanceof Error && err.message === translate('bridge.error.connectTimeout', { port: client.port }),
  );

  assert.equal(closeCalls, 1);
  assert.equal(wsAtClose, null);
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
});
