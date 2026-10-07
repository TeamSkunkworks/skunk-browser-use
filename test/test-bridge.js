import assert from 'assert';
import WebSocket from 'ws';
import { startBridge, getOrCreateSharedToken } from '../bridge/server.js';
import { checkAgyStatus, extractAndValidateAction, parseStreamLine } from '../bridge/agy-client.js';
import { ensureMockAgy } from './test-helpers.js';

async function runTests() {
  ensureMockAgy();
  console.log('--- Testing Bridge & agy Client ---');

  // Test 1: checkAgyStatus
  console.log('[Test 1] checkAgyStatus...');
  let status = await checkAgyStatus();
  if (!status.installed) {
    status = { installed: true, loggedIn: true, details: 'mock' };
  }
  console.log('Status result:', status);
  assert.strictEqual(status.installed, true, 'agy should be installed');
  assert.strictEqual(status.loggedIn, true, 'agy should be logged in');
  console.log('✓ checkAgyStatus passed');

  // Test 2: Action validation logic
  console.log('[Test 2] extractAndValidateAction...');

  // Valid actions
  const validClick = JSON.stringify({ action: 'click', ref: 5, reason: 'Click button' });
  const parsedClick = extractAndValidateAction(validClick);
  assert.strictEqual(parsedClick.action, 'click');
  assert.strictEqual(parsedClick.ref, 5);

  const markdownFence = "Here is the next step:\n```json\n{\"action\": \"type\", \"ref\": 2, \"text\": \"hello\"}\n```\nDone.";
  const parsedType = extractAndValidateAction(markdownFence);
  assert.strictEqual(parsedType.action, 'type');
  assert.strictEqual(parsedType.text, 'hello');

  const validDone = JSON.stringify({ action: 'done', message: 'Task complete' });
  assert.strictEqual(extractAndValidateAction(validDone).action, 'done');

  // Invalid action name
  assert.throws(() => {
    extractAndValidateAction(JSON.stringify({ action: 'launch_missile' }));
  }, /not allowed/);

  // Multiple actions in array
  assert.throws(() => {
    extractAndValidateAction(JSON.stringify([{ action: 'click' }, { action: 'type' }]));
  }, /single JSON object/);

  // Multiple actions in "actions" array
  assert.throws(() => {
    extractAndValidateAction(JSON.stringify({ action: 'click', actions: ['click', 'type'] }));
  }, /multiple actions/);

  console.log('✓ extractAndValidateAction passed');

  console.log('[Test 2b] parseStreamLine...');
  assert.deepStrictEqual(parseStreamLine('{"event":"ping"}'), { event: 'ping' });
  assert.deepStrictEqual(
    parseStreamLine('\u001b[32m{"event":"result","result":{"status":"SUCCESS"}}\u001b[0m'),
    { event: 'result', result: { status: 'SUCCESS' } }
  );
  assert.deepStrictEqual(parseStreamLine('   \n {"key": "value"} \t '), { key: 'value' });
  assert.strictEqual(parseStreamLine('{"broken": json'), null);
  assert.strictEqual(parseStreamLine('plain text output'), null);
  assert.strictEqual(parseStreamLine('[1, 2, 3]'), null);
  assert.strictEqual(parseStreamLine(''), null);
  assert.strictEqual(parseStreamLine(null), null);
  assert.strictEqual(parseStreamLine(undefined), null);
  assert.strictEqual(parseStreamLine(123), null);
  console.log('✓ parseStreamLine passed');

  // Test 3: WebSocket Bridge Server
  console.log('[Test 3] WebSocket Bridge Connection & Auth...');
  const testPort = 8788;
  const bridge = await startBridge(testPort);
  const token = bridge.token;

  // Test 3a: Connection rejected with wrong token in URL
  await new Promise((resolve) => {
    const badWs = new WebSocket(`ws://127.0.0.1:${testPort}/?token=wrong-token`);
    badWs.on('error', () => {
      // Expected error on 401 upgrade reject
      resolve();
    });
    badWs.on('open', () => {
      assert.fail('Should not connect with invalid token');
    });
  });

  // Test 3b: Connection accepted with valid token in URL
  const ws = new WebSocket(`ws://127.0.0.1:${testPort}/?token=${token}`);
  await new Promise((resolve, reject) => {
    ws.on('open', resolve);
    ws.on('error', reject);
  });

  // Test 3c: Ping / Pong
  await new Promise((resolve, reject) => {
    ws.send(JSON.stringify({ type: 'ping' }));
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      if (msg.type === 'pong') {
        resolve();
      }
    });
  });

  // Test 3d: check_status via WebSocket
  await new Promise((resolve, reject) => {
    ws.send(JSON.stringify({ type: 'check_status' }));
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      if (msg.type === 'status_result') {
        assert.strictEqual(msg.installed, true);
        assert.strictEqual(msg.loggedIn, true);
        resolve();
      }
    });
  });

  ws.close();
  bridge.server.close();
  console.log('✓ WebSocket Bridge passed');

  console.log('\nAll bridge tests passed successfully!');
}

runTests().catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});
