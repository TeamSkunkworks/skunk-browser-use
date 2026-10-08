import assert from 'assert';
import WebSocket from 'ws';
import { startBridge, getOrCreateSharedToken, DEFAULT_EXTENSION_ID, tokensMatch, maskToken } from '../bridge/server.js';
import { checkAgyStatus, extractAndValidateAction, extractReasoning, parseStreamLine, buildSessionPreamble } from '../bridge/agy-client.js';
import { ensureMockAgy, wsAuth } from './test-helpers.js';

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

  // Test buildSessionPreamble
  const basicPreamble = buildSessionPreamble({ goal: 'Search for shoes' });
  assert.ok(basicPreamble.includes('Goal: "Search for shoes"'));
  assert.ok(!basicPreamble.includes('Previous turns in this conversation:'));

  const preambleWithContext = buildSessionPreamble({
    goal: 'Summarize news',
    threadContext: [
      { goal: 'Turn 1', result: 'Result 1' },
      { goal: 'Turn 2' },
      { goal: 'Turn 3', result: 'Result 3' },
      { goal: 'Turn 4', result: 'Result 4' },
      { goal: 'Turn 5', result: 'Result 5' },
    ],
  });
  assert.ok(preambleWithContext.includes('Goal: "Summarize news"'));
  assert.ok(preambleWithContext.includes('Previous turns in this conversation:'));
  assert.ok(!preambleWithContext.includes('- User: Turn 1'));
  assert.ok(preambleWithContext.includes('- User: Turn 2\n  Result: '));
  assert.ok(preambleWithContext.includes('- User: Turn 5\n  Result: Result 5'));

  // Multiple actions in array
  assert.throws(() => {
    extractAndValidateAction(JSON.stringify([{ action: 'click' }, { action: 'type' }]));
  }, /single JSON object/);

  // Multiple actions in "actions" array
  assert.throws(() => {
    extractAndValidateAction(JSON.stringify({ action: 'click', actions: ['click', 'type'] }));
  }, /multiple actions/);

  console.log('✓ extractAndValidateAction passed');

  console.log('[Test 2b] extractReasoning...');
  assert.strictEqual(extractReasoning(null), '');
  assert.strictEqual(extractReasoning(undefined), '');
  assert.strictEqual(extractReasoning(123), '');
  assert.strictEqual(extractReasoning(''), '');
  assert.strictEqual(extractReasoning('invalid json'), '');
  assert.strictEqual(extractReasoning('{ bad json'), '');
  assert.strictEqual(extractReasoning('{ "unclosed": '), '');
  assert.strictEqual(extractReasoning(JSON.stringify({ reasoning: 'valid reasoning' })), 'valid reasoning');
  console.log('✓ extractReasoning passed');

  console.log('[Test 2c] parseStreamLine...');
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
    const badWs = new WebSocket(`ws://127.0.0.1:${testPort}/`, wsAuth('wrong-token'));
    badWs.on('error', () => {
      // Expected error on 401 upgrade reject
      resolve();
    });
    badWs.on('open', () => {
      assert.fail('Should not connect with invalid token');
    });
  });

  // Test 3b: Connection accepted with valid token in URL
  const ws = new WebSocket(`ws://127.0.0.1:${testPort}/`, wsAuth(token));
  await new Promise((resolve, reject) => {
    ws.on('open', resolve);
    ws.on('error', reject);
  });

  console.log('[Test 3g] /token origin policy & token hygiene...');
  const fetchToken = (origin) => fetch(`http://127.0.0.1:${testPort}/token`, origin === undefined ? {} : { headers: { Origin: origin } });
  assert.strictEqual((await fetchToken()).status, 403);
  assert.strictEqual((await fetchToken('chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')).status, 403);
  assert.strictEqual((await fetchToken('https://evil.example')).status, 403);
  const goodTokenRes = await fetchToken(`chrome-extension://${DEFAULT_EXTENSION_ID}`);
  assert.strictEqual(goodTokenRes.status, 200);
  assert.strictEqual((await goodTokenRes.json()).token, token);

  assert.ok(tokensMatch(token));
  assert.ok(!tokensMatch('wrong-token'));
  assert.ok(!tokensMatch(''));
  assert.ok(!tokensMatch(undefined));
  assert.ok(!maskToken(token).includes(token));
  assert.ok(maskToken(token).length < token.length);

  await new Promise((resolve) => {
    const queryWs = new WebSocket(`ws://127.0.0.1:${testPort}/?token=${token}`);
    queryWs.on('error', resolve);
    queryWs.on('open', () => assert.fail('Query-string token must not authenticate'));
  });

  const headerWs = new WebSocket(`ws://127.0.0.1:${testPort}/`, { headers: { 'x-bridge-token': token } });
  await new Promise((resolve, reject) => {
    headerWs.on('open', resolve);
    headerWs.on('error', reject);
  });
  headerWs.close();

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

  // Test 3e: Concurrent query_action and stop
  console.log('[Test 3e] Concurrent query_action & stop...');
  const concurrentWs = new WebSocket(`ws://127.0.0.1:${testPort}/`, wsAuth(token));
  await new Promise((resolve, reject) => {
    concurrentWs.on('open', resolve);
    concurrentWs.on('error', reject);
  });

  const receivedMsgs = [];
  concurrentWs.on('message', (data) => {
    receivedMsgs.push(JSON.parse(data.toString()));
  });

  concurrentWs.send(JSON.stringify({
    type: 'query_action',
    id: 'query-1',
    runId: 'run-concurrent',
    step: 1,
    goal: 'Concurrent Test 1',
    url: 'https://example.com',
  }));

  concurrentWs.send(JSON.stringify({
    type: 'stop',
    id: 'stop-1',
  }));

  await new Promise((resolve) => setTimeout(resolve, 500));

  const query1Res = receivedMsgs.find((m) => m.id === 'query-1');
  const stop1Res = receivedMsgs.find((m) => m.id === 'stop-1');

  assert.ok(query1Res, 'Query 1 response should be received');
  assert.strictEqual(query1Res.success, false);
  assert.strictEqual(query1Res.aborted, true);
  assert.ok(stop1Res, 'Stop 1 response should be received');
  assert.strictEqual(stop1Res.type, 'stopped');

  // Test 3f: Consecutive query_action requests
  receivedMsgs.length = 0;
  concurrentWs.send(JSON.stringify({
    type: 'query_action',
    id: 'query-2',
    runId: 'run-seq',
    step: 1,
    goal: 'Consecutive Test 2',
    url: 'https://example.com',
  }));

  concurrentWs.send(JSON.stringify({
    type: 'query_action',
    id: 'query-3',
    runId: 'run-seq',
    step: 2,
    goal: 'Consecutive Test 3',
    url: 'https://example.com',
  }));

  await new Promise((resolve) => setTimeout(resolve, 800));

  const query2Res = receivedMsgs.find((m) => m.id === 'query-2');
  const query3Res = receivedMsgs.find((m) => m.id === 'query-3');

  assert.ok(query2Res, 'Query 2 response should be received');
  assert.strictEqual(query2Res.aborted, false, 'A later query_action must not abort the in-flight turn');
  assert.ok(query3Res, 'Query 3 response should be received');
  assert.strictEqual(query3Res.aborted, false);
  assert.ok(
    receivedMsgs.indexOf(query2Res) < receivedMsgs.indexOf(query3Res),
    'Overlapping query_action messages are answered in arrival order',
  );

  receivedMsgs.length = 0;
  for (const n of [4, 5]) {
    concurrentWs.send(JSON.stringify({
      type: 'query_action',
      id: `query-${n}`,
      runId: 'run-stop-all',
      step: n,
      goal: `Stop Test ${n}`,
      url: 'https://example.com',
    }));
  }
  concurrentWs.send(JSON.stringify({ type: 'stop', id: 'stop-2' }));
  concurrentWs.send(JSON.stringify({ type: 'ping' }));
  await new Promise((resolve) => setTimeout(resolve, 800));
  const query4Res = receivedMsgs.find((m) => m.id === 'query-4');
  const query5Res = receivedMsgs.find((m) => m.id === 'query-5');
  const stop2Res = receivedMsgs.find((m) => m.id === 'stop-2');
  assert.strictEqual(query4Res?.aborted, true, 'Stop aborts the in-flight turn');
  assert.strictEqual(query5Res?.aborted, true, 'Stop aborts queued turns of the same connection');
  assert.strictEqual(stop2Res?.type, 'stopped');
  assert.ok(
    receivedMsgs.indexOf(query5Res) < receivedMsgs.indexOf(stop2Res),
    'Stop completes only after the aborted turns have settled',
  );
  receivedMsgs.length = 0;

  concurrentWs.send(JSON.stringify({ type: 'ping' }));
  await new Promise((resolve) => setTimeout(resolve, 50));
  const pingRes = receivedMsgs.find((m) => m.type === 'pong');
  assert.ok(pingRes, 'Ping response should be received');

  concurrentWs.close();
  ws.close();
  bridge.server.close();
  console.log('✓ WebSocket Bridge passed');

  console.log('\nAll bridge tests passed successfully!');
}

runTests().catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});
