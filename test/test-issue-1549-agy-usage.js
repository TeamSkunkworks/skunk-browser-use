import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgySession, addUsage, normalizeUsage } from '../bridge/backends/agy-session.js';

const DETAIL_KEYS = ['inputTokens', 'outputTokens', 'thinkingTokens', 'cacheReadTokens'];

function readTurn(session, usage) {
  return AgySession.prototype.readTurnUsage.call(session, { result: { usage } });
}

test('agy ignores invalid token counts and derives only safe totals from complete details', () => {
  for (const value of [-5, 1.5, Number.MAX_SAFE_INTEGER + 1, '2', null, true]) {
    const invalid = { total_tokens: value, input_tokens: value, output_tokens: value, thinking_tokens: value, cache_read_tokens: value };
    assert.equal(normalizeUsage(invalid), null);
    assert.deepEqual(normalizeUsage({ ...invalid, input_tokens: 0 }), { inputTokens: 0 });
  }
  assert.deepEqual(normalizeUsage({ total_tokens: -5, input_tokens: 2, output_tokens: 3, thinking_tokens: 1 }), {
    inputTokens: 2, outputTokens: 3, thinkingTokens: 1, totalTokens: 6,
  });
  assert.deepEqual(normalizeUsage({ input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: 1, thinking_tokens: 0 }), {
    inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 1, thinkingTokens: 0,
  });
});

test('an all-gap usage snapshot is unreported but establishes the next baseline', () => {
  const session = { cumulativeUsage: null };
  assert.deepEqual(readTurn(session, { input_tokens: 2 }), { inputTokens: 2 });
  assert.equal(readTurn(session, { output_tokens: 5 }), null);
  assert.deepEqual(readTurn(session, { output_tokens: 7 }), { outputTokens: 2 });
});

test('total_tokens only keeps the reported total and does not invent detail zeros', () => {
  const usage = normalizeUsage({ total_tokens: 40 });
  assert.equal(usage.totalTokens, 40);
  assert.equal(usage.incomplete, undefined);
  for (const key of DETAIL_KEYS) {
    assert.equal(Object.hasOwn(usage, key), false);
    assert.equal(Number.isFinite(usage[key]), false);
  }
});

test('an explicit zero stays zero and an omitted detail stays unreported', () => {
  const usage = normalizeUsage({ input_tokens: 0, output_tokens: 3, total_tokens: 3 });
  assert.equal(usage.inputTokens, 0);
  assert.equal(usage.outputTokens, 3);
  assert.equal(usage.totalTokens, 3);
  assert.equal(Object.hasOwn(usage, 'thinkingTokens'), false);
  assert.equal(Object.hasOwn(usage, 'cacheReadTokens'), false);
  assert.notEqual(usage.thinkingTokens, 0);
  assert.notEqual(usage.cacheReadTokens, 0);
});

test('a detail that disappears and returns is not charged to the returning turn', () => {
  const session = { cumulativeUsage: null };
  const reported = {
    output_tokens: 2,
    thinking_tokens: 1,
    cache_read_tokens: 0,
  };
  const first = readTurn(session, { ...reported, input_tokens: 10, total_tokens: 13 });
  assert.equal(first.inputTokens, 10);
  assert.equal(first.cacheReadTokens, 0);

  const omitted = readTurn(session, { total_tokens: 20 });
  assert.equal(omitted.totalTokens, 7);
  assert.equal(Number.isFinite(omitted.inputTokens), false);
  assert.equal(Number.isFinite(omitted.outputTokens), false);

  const returned = readTurn(session, { ...reported, input_tokens: 25, total_tokens: 28 });
  assert.equal(Number.isFinite(returned.inputTokens), false);
  assert.notEqual(returned.inputTokens, 25);
  assert.notEqual(returned.inputTokens, 15);
  assert.equal(returned.totalTokens, 8);

  const followed = readTurn(session, { ...reported, input_tokens: 28, output_tokens: 4, total_tokens: 33 });
  assert.equal(followed.inputTokens, 3);
  assert.equal(followed.outputTokens, 2);
  assert.equal(followed.cacheReadTokens, 0);
  assert.equal(followed.totalTokens, 5);
});

test('a reported total is kept and unreported details are not summed as a complete breakdown', () => {
  const totalOnly = normalizeUsage({ total_tokens: 80 });
  assert.equal(totalOnly.totalTokens, 80);
  const complete = { inputTokens: 10, outputTokens: 2, thinkingTokens: 1, cacheReadTokens: 0, totalTokens: 13 };
  const summed = addUsage(complete, totalOnly);
  assert.equal(summed.totalTokens, 93);
  assert.equal(summed.incomplete, undefined);
  for (const key of DETAIL_KEYS) assert.equal(Object.hasOwn(summed, key), false);
  assert.deepEqual(addUsage(totalOnly, complete), summed);
  const partial = addUsage(
    { inputTokens: 10, outputTokens: 2, totalTokens: 13 },
    { inputTokens: 4, thinkingTokens: 1, totalTokens: 10 },
  );
  assert.equal(partial.inputTokens, 14);
  assert.equal(partial.totalTokens, 23);
  assert.equal(Object.hasOwn(partial, 'outputTokens'), false);
  assert.equal(Object.hasOwn(partial, 'thinkingTokens'), false);
  assert.deepEqual(addUsage(
    { inputTokens: 1, outputTokens: 2, thinkingTokens: 3, cacheReadTokens: 4, totalTokens: 6 },
    { inputTokens: 10, outputTokens: 20, thinkingTokens: 30, cacheReadTokens: 40, totalTokens: 60 },
  ), { inputTokens: 11, outputTokens: 22, thinkingTokens: 33, cacheReadTokens: 44, totalTokens: 66 });
  assert.deepEqual(addUsage(complete, { incomplete: true }), {
    inputTokens: 10,
    outputTokens: 2,
    thinkingTokens: 1,
    cacheReadTokens: 0,
    minimumTotalTokens: 13,
    incomplete: true,
  });
});

test('details missing from the first snapshot stay out of the turn that first reports them', () => {
  const session = { cumulativeUsage: null };
  const totalOnly = readTurn(session, { total_tokens: 13 });
  assert.deepEqual(totalOnly, { totalTokens: 13 });

  const returned = readTurn(session, { input_tokens: 15, total_tokens: 28 });
  assert.equal(Object.hasOwn(returned, 'inputTokens'), false);
  assert.equal(returned.totalTokens, 15);

  const next = readTurn(session, { input_tokens: 18, output_tokens: 4, total_tokens: 33 });
  assert.equal(next.inputTokens, 3);
  assert.equal(Object.hasOwn(next, 'outputTokens'), false);
  assert.equal(next.totalTokens, 5);

  const followed = readTurn(session, { input_tokens: 19, output_tokens: 6, total_tokens: 36 });
  assert.equal(followed.inputTokens, 1);
  assert.equal(followed.outputTokens, 2);
  assert.equal(followed.totalTokens, 3);
});

test('a missing total does not drop the next reported total from the budget delta', () => {
  const session = { cumulativeUsage: null };
  const first = readTurn(session, {
    input_tokens: 10,
    output_tokens: 2,
    thinking_tokens: 1,
    cache_read_tokens: 0,
    total_tokens: 13,
  });
  assert.equal(first.totalTokens, 13);
  const missingTotal = readTurn(session, { input_tokens: 12 });
  assert.equal(missingTotal.inputTokens, 2);
  assert.equal(Number.isFinite(missingTotal.totalTokens), false);
  const returned = readTurn(session, {
    input_tokens: 20,
    output_tokens: 4,
    thinking_tokens: 2,
    cache_read_tokens: 0,
    total_tokens: 26,
  });
  assert.equal(returned.totalTokens, 13);
  assert.equal(returned.inputTokens, 8);
});
