import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildObservation } from '../bridge/backends/agy-client.js';
import { AgySession } from '../bridge/backends/agy-session.js';

const consoleLines = [
  'log: fixture console alpha',
  'error: fixture console bravo',
  'log: fixture console charlie',
  'warning: fixture console delta',
  'error: fixture console echo',
];
const networkLines = [
  'GET 200 https://example.com/fixture/alpha',
  'POST 500 https://example.com/fixture/bravo',
  'GET 200 https://example.com/fixture/charlie',
  'GET 404 https://example.com/fixture/delta',
  'POST 503 https://example.com/fixture/echo',
];
const base = {
  url: 'https://example.com',
  title: 'T',
  snapshotText: 'hi',
  step: 3,
};
const occurrences = (text, line) => text.split(line).length - 1;

test('read_console lines already in Last action result are not repeated in Recent console', () => {
  const prompt = buildObservation({
    ...base,
    consoleText: consoleLines.join('\n'),
    networkText: 'GET 200 https://example.com/quiet',
    history: [{ step: 2, action: 'read_console', status: 'success' }],
    lastResults: [{ action: 'read_console', detail: consoleLines.join('\n') }],
  });
  for (const line of consoleLines) assert.equal(occurrences(prompt, line), 1, line);
  assert.ok(!prompt.includes('Recent console:'), 'No duplicate Recent console block');
  assert.ok(prompt.includes('Last action result'), 'The read result is kept');
});

test('read_network lines already in Last action result are not repeated in Recent network', () => {
  const prompt = buildObservation({
    ...base,
    consoleText: 'log: quiet',
    networkText: networkLines.join('\n'),
    history: [{ step: 2, action: 'read_network', status: 'success' }],
    lastResults: [{ action: 'read_network', detail: networkLines.join('\n') }],
  });
  for (const line of networkLines) assert.equal(occurrences(prompt, line), 1, line);
  assert.ok(!prompt.includes('Recent network:'), 'No duplicate Recent network block');
  assert.ok(prompt.includes('Last action result'), 'The read result is kept');
});

test('log lines that appear after a read stay in the Recent block', () => {
  const newConsoleLine = 'error: fixture console golf';
  const consolePrompt = buildObservation({
    ...base,
    consoleText: [...consoleLines, newConsoleLine].join('\n'),
    networkText: 'GET 200 https://example.com/quiet',
    history: [{ step: 2, action: 'read_console', status: 'success' }],
    lastResults: [{ action: 'read_console', detail: consoleLines.join('\n') }],
  });
  for (const line of consoleLines) assert.equal(occurrences(consolePrompt, line), 1, line);
  assert.equal(occurrences(consolePrompt, newConsoleLine), 1, newConsoleLine);
  assert.ok(consolePrompt.includes('Recent console:'), 'The new console line keeps the block');

  const newNetworkLine = 'POST 500 https://example.com/fixture/golf';
  const networkPrompt = buildObservation({
    ...base,
    consoleText: 'log: quiet',
    networkText: [...networkLines, newNetworkLine].join('\n'),
    history: [{ step: 2, action: 'read_network', status: 'success' }],
    lastResults: [{ action: 'read_network', detail: networkLines.join('\n') }],
  });
  for (const line of networkLines) assert.equal(occurrences(networkPrompt, line), 1, line);
  assert.equal(occurrences(networkPrompt, newNetworkLine), 1, newNetworkLine);
  assert.ok(networkPrompt.includes('Recent network:'), 'The new failed request keeps the block');
});

test('Recent blocks still appear when no read result is carried in Last action result', () => {
  const consolePrompt = buildObservation({
    ...base,
    consoleText: consoleLines.join('\n'),
    networkText: 'GET 200 https://example.com/quiet',
    history: [{ step: 2, action: 'read_console', status: 'success' }],
  });
  for (const line of consoleLines) assert.equal(occurrences(consolePrompt, line), 1, line);
  assert.ok(consolePrompt.includes('Recent console:'), 'A new session keeps the console context');

  const networkPrompt = buildObservation({
    ...base,
    consoleText: 'log: quiet',
    networkText: networkLines.join('\n'),
    history: [{ step: 2, action: 'read_network', status: 'success' }],
  });
  for (const line of networkLines) assert.equal(occurrences(networkPrompt, line), 1, line);
  assert.ok(networkPrompt.includes('Recent network:'), 'A new session keeps the network context');

  const failedPrompt = buildObservation({
    ...base,
    consoleText: consoleLines.join('\n'),
    networkText: networkLines.join('\n'),
    history: [{ step: 2, action: 'click', status: 'failed' }],
  });
  assert.ok(failedPrompt.includes('Recent console:'), 'A failed step still shows the console');
  assert.ok(failedPrompt.includes('Recent network:'), 'A failed step still shows the network');
});

test('lines cut off in Last action result stay in the Recent block', () => {
  const headLines = Array.from({ length: 45 }, (_, index) => `log: head-${index} ${'x'.repeat(90)}`);
  const prompt = buildObservation({
    ...base,
    consoleText: headLines.slice(-5).join('\n'),
    networkText: 'GET 200 https://example.com/quiet',
    history: [{ step: 2, action: 'read_console', status: 'success' }],
    lastResults: [{ action: 'read_console', detail: headLines.join('\n') }],
  });
  assert.equal(occurrences(prompt, headLines[0]), 1, headLines[0]);
  assert.equal(occurrences(prompt, headLines.at(-1)), 1, headLines.at(-1));
  assert.ok(prompt.includes('Recent console:'), 'The lines past the result cap are kept');
});

function scriptedSession(written) {
  const session = new AgySession({ scope: 'browser', goal: 'Check the page' });
  session.proc = {
    stdin: {
      write(line, cb) {
        written.push(JSON.parse(line).message.content);
        if (cb) cb();
      },
    },
  };
  return session;
}

async function observe(session, params) {
  const pending = session.turn({ url: 'https://example.com/', title: 'Example', snapshotText: 'Body text', ...params });
  session.onData(JSON.stringify({
    event: 'result',
    result: { status: 'SUCCESS', structured_output: { action: 'scroll', direction: 'down' } },
  }) + '\n');
  await pending;
}

test('a fresh session still receives log lines that only a previous session saw', async () => {
  const written = [];
  const session = scriptedSession(written);
  await observe(session, {
    step: 2,
    history: [{ step: 1, action: 'read_console', status: 'success' }],
    consoleText: consoleLines.join('\n'),
    lastResults: [{ action: 'read_console', detail: consoleLines.join('\n') }],
  });
  for (const line of consoleLines) assert.equal(occurrences(written.at(-1), line), 1, line);
  assert.ok(!written.at(-1).includes('Recent console:'), 'The read turn does not duplicate the lines');

  await observe(session, {
    step: 3,
    history: [{ step: 2, action: 'click', status: 'success' }],
    consoleText: consoleLines.join('\n'),
  });
  for (const line of consoleLines) assert.equal(occurrences(written.at(-1), line), 0, line);

  const freshWritten = [];
  const freshSession = scriptedSession(freshWritten);
  await observe(freshSession, {
    step: 3,
    history: [{ step: 2, action: 'click', status: 'success' }],
    consoleText: consoleLines.join('\n'),
  });
  for (const line of consoleLines) assert.equal(occurrences(freshWritten.at(-1), line), 1, line);
  assert.ok(freshWritten.at(-1).includes('Recent console:'), 'The fresh session receives the block again');
});
