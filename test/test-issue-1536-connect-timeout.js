import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BridgeClient } from '../extension/connection/bridge-client.js';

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
