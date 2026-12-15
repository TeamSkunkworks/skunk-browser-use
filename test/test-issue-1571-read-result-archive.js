import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgySession } from '../bridge/backends/agy-session.js';
import { buildObservation } from '../bridge/backends/agy-client.js';
import { buildQueryActionPayload } from '../extension/connection/bridge-client.js';

function archiveOf(count, extra = {}) {
  return {
    results: Array.from({ length: count }, (_, index) => ({
      id: `r${index + 1}`,
      action: 'read',
      source: `https://example.com/page-${index + 1}`,
      length: 1000 + index,
    })),
    omittedCount: 0,
    cleared: false,
    ...extra,
  };
}

function createSession() {
  const session = new AgySession({ goal: '자료 비교', agyPath: 'agy' });
  session.proc = { exitCode: null, killed: false };
  const sentPrompts = [];
  session.exchange = async (parts, _signal, onCommit) => {
    onCommit();
    sentPrompts.push(parts.map((p) => p.text).join('\n'));
    return { action: 'wait', timeoutMs: 100 };
  };
  return { session, sentPrompts };
}

function turnParams(step, readResultArchive, extra = {}) {
  return {
    step,
    url: 'https://example.com/page-1',
    title: 'Page',
    snapshotText: 'Body',
    interactiveElements: [],
    readResultArchive,
    ...extra,
  };
}

function countOccurrences(text, needle) {
  return text.split(needle).length - 1;
}

test('buildQueryActionPayload preserves readResultArchive for the bridge', () => {
  const archive = archiveOf(2);
  const payload = buildQueryActionPayload({ goal: 'G', readResultArchive: archive });
  assert.deepEqual(payload.readResultArchive, archive);
});

test('buildObservation formats unchanged and dropped archive notices', () => {
  const base = { step: 4, url: 'https://example.com/', title: 'T', snapshotText: 'Body', interactiveElements: [] };
  const unchanged = buildObservation({ ...base, readResultArchiveUnchangedSince: 2 });
  assert.match(unchanged, /Retained read results unchanged since step 2; IDs, sources, and sizes are listed in that earlier observation\./);
  assert.doesNotMatch(unchanged, /Retained read results \(content is not repeated\)/);

  const dropped = buildObservation({ ...base, readResultArchiveDropped: true });
  assert.match(dropped, /Retained read results from earlier in this session are no longer available; their IDs cannot be retrieved\./);
});

test('AgySession sends an unchanged archive list only on the first of three turns', async () => {
  const { session, sentPrompts } = createSession();
  const archive = archiveOf(8);
  await session.turn(turnParams(1, archive));
  await session.turn(turnParams(2, archive));
  await session.turn(turnParams(3, archive));

  assert.equal(countOccurrences(sentPrompts.join('\n'), 'Retained read results (content is not repeated):'), 1);
  for (let index = 1; index <= 8; index += 1) {
    assert.equal(countOccurrences(sentPrompts.join('\n'), `- r${index}:`), 1, `r${index} row sent once`);
  }
  assert.ok(sentPrompts[1].includes('Retained read results unchanged since step 1'));
  assert.ok(sentPrompts[2].includes('Retained read results unchanged since step 1'));

  const rowBytes = (prompt) => prompt.split('\n').filter((line) => /^- r\d+:/.test(line)).reduce((total, line) => total + Buffer.byteLength(line), 0);
  const sentRowBytes = sentPrompts.reduce((total, prompt) => total + rowBytes(prompt), 0);
  assert.equal(sentRowBytes, rowBytes(sentPrompts[0]));
  assert.ok(sentRowBytes < rowBytes(sentPrompts[0]) * 3);
});

test('AgySession resends the archive when IDs, omitted count, or cleared state change', async () => {
  const { session, sentPrompts } = createSession();
  await session.turn(turnParams(1, archiveOf(2)));
  await session.turn(turnParams(2, archiveOf(3)));
  assert.ok(sentPrompts[1].includes('- r3: read, 1002 characters, source https://example.com/page-3'));
  assert.ok(sentPrompts[1].includes('Retained read results (content is not repeated):'));

  await session.turn(turnParams(3, archiveOf(3, { omittedCount: 2 })));
  assert.match(sentPrompts[2], /2 read results could not be retained because the archive limit was reached\./);

  await session.turn(turnParams(4, { results: [], omittedCount: 0, cleared: true }));
  assert.match(sentPrompts[3], /Earlier retained results were cleared after a secret-value or permission change; their IDs are unavailable\./);
  assert.doesNotMatch(sentPrompts[3], /- r1:/);

  await session.turn(turnParams(5, { results: [], omittedCount: 0, cleared: true }));
  assert.doesNotMatch(sentPrompts[4], /cleared after a secret-value or permission change/);
  assert.ok(sentPrompts[4].includes('Retained read results unchanged since step 4'));
});

test('AgySession announces that retained results are gone when the archive empties', async () => {
  const { session, sentPrompts } = createSession();
  await session.turn(turnParams(1, archiveOf(2)));
  await session.turn(turnParams(2, undefined));
  assert.match(sentPrompts[1], /Retained read results from earlier in this session are no longer available; their IDs cannot be retrieved\./);

  await session.turn(turnParams(3, undefined));
  assert.doesNotMatch(sentPrompts[2], /no longer available/);
  assert.doesNotMatch(sentPrompts[2], /Retained read results unchanged since step/);
});

test('A new session resends the archive list in full', async () => {
  const archive = archiveOf(2);
  const first = createSession();
  await first.session.turn(turnParams(1, archive));
  const revived = createSession();
  revived.session.revived = true;
  await revived.session.turn(turnParams(1, archive));
  assert.ok(revived.sentPrompts[0].includes('- r1: read, 1000 characters, source https://example.com/page-1'));
  assert.ok(revived.sentPrompts[0].includes('- r2: read, 1001 characters, source https://example.com/page-2'));
});

test('AgySession resends the archive after a discarded or failed previous turn', async () => {
  const { session, sentPrompts } = createSession();
  const archive = archiveOf(2);
  await session.turn(turnParams(1, archive));
  await session.turn(turnParams(2, archive));
  assert.ok(sentPrompts[1].includes('unchanged since step 1'));

  await session.turn(turnParams(3, archive, { previousError: 'invalid action' }));
  assert.ok(sentPrompts[2].includes('- r1: read, 1000 characters, source https://example.com/page-1'));
  assert.doesNotMatch(sentPrompts[2], /unchanged since step/);

  await session.turn(turnParams(4, archive));
  assert.ok(sentPrompts[3].includes('unchanged since step 3'));

  session.abortedTurnWritten = true;
  await session.turn(turnParams(5, archive));
  assert.ok(sentPrompts[4].includes('- r2: read, 1001 characters, source https://example.com/page-2'));
  assert.match(sentPrompts[4], /previous model query was paused before execution/);
});

test('AgySession resends the archive for a new run on the same session and announces an empty archive', async () => {
  const { session, sentPrompts } = createSession();
  const archive = archiveOf(2);
  await session.turn(turnParams(1, archive));
  await session.turn(turnParams(2, archive));
  assert.ok(sentPrompts[1].includes('unchanged since step 1'));

  session.beginRun({ runId: 'next-run', goal: '다시 비교' });
  await session.turn(turnParams(1, archive));
  assert.ok(sentPrompts[2].includes('- r1: read, 1000 characters, source https://example.com/page-1'));
  assert.doesNotMatch(sentPrompts[2], /unchanged since step/);

  session.beginRun({ runId: 'third-run', goal: '새로 확인' });
  await session.turn(turnParams(1, undefined));
  assert.match(sentPrompts[3], /no longer available; their IDs cannot be retrieved/);
});

test('A failed exchange before writing does not consume the archive notice', async () => {
  const { session, sentPrompts } = createSession();
  const archive = archiveOf(1);
  await session.turn(turnParams(1, archive));
  const originalExchange = session.exchange;
  session.exchange = async () => { throw new Error('stdin closed'); };
  await assert.rejects(session.turn(turnParams(2, archiveOf(2))), /stdin closed/);
  session.exchange = originalExchange;
  await session.turn(turnParams(2, archiveOf(2)));
  assert.ok(sentPrompts[1].includes('- r2: read, 1001 characters, source https://example.com/page-2'));
});
