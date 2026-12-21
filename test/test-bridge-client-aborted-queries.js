import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BridgeClient } from '../extension/connection/bridge-client.js';

function connectedClient(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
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
    send() {}
    close() {}
  };
  return {
    client: new BridgeClient(),
    reply(id, type = 'action_result') {
      socket.onmessage({ data: JSON.stringify({ id, type }) });
    },
    disconnect() { socket.onclose(); },
  };
}

async function abortQuery(client, callback) {
  const controller = new AbortController();
  let id;
  const query = client.queryAction({ goal: 'test' }, {
    signal: controller.signal,
    onSent: (sentId) => { id = sentId; },
    onAbortedResult: callback,
  });
  controller.abort('stopped');
  await assert.rejects(query, { name: 'AbortError' });
  assert.ok(id);
  return id;
}

test('aborted queries deliver only the newest 32 callbacks and consume replies once', async (t) => {
  const { client, reply } = connectedClient(t);
  await client.connect();
  const received = [];
  const ids = [];
  for (let i = 0; i < 33; i += 1) ids.push(await abortQuery(client, () => received.push(i)));
  for (const id of ids) {
    reply(id);
    reply(id);
  }
  assert.deepEqual(received, Array.from({ length: 32 }, (_, i) => i + 1));
  assert.equal(client.abortedQueries.size, 0);
});

test('aborted query callbacks are released on expiry, terminal replies, and disconnect', async (t) => {
  const { client, reply, disconnect } = connectedClient(t);
  await client.connect();
  const unexpected = () => assert.fail('an expired or completed query invoked its callback');
  const expired = await abortQuery(client, unexpected);
  t.mock.timers.tick(30_000);
  assert.equal(client.abortedQueries.size, 0);
  reply(expired);
  for (const type of ['stopped', 'error']) {
    const id = await abortQuery(client, unexpected);
    reply(id, type);
    reply(id);
  }
  await abortQuery(client, unexpected);
  disconnect();
  assert.equal(client.abortedQueries.size, 0);
});
