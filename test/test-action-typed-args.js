import assert from 'node:assert/strict';
import test from 'node:test';
import { extractAndValidateAction } from '../bridge/agy-client.js';

test('press_enter accepts only boolean values in every action input format', () => {
  for (const pressEnter of ['false', 'true', 0, 1, [], {}, '   ', '\t', '']) {
    const type = { action: 'type', ref: 1, text: 'hi', press_enter: pressEnter, reason: 'type' };
    for (const input of [
      type,
      { action: 'type', args: { ref: 1, text: 'hi', press_enter: pressEnter }, reason: 'type' },
      { action: 'batch', actions: [structuredClone(type), { action: 'click', ref: 2 }], reason: 'batch' },
      { structured_output: structuredClone(type) },
      JSON.stringify(type),
    ]) {
      assert.throws(() => extractAndValidateAction(input), /"press_enter" to be a boolean/, String(pressEnter));
    }
  }
});

test('boolean and omitted press_enter pass through unchanged', () => {
  assert.equal(extractAndValidateAction({ action: 'type', ref: 1, text: 'hi', press_enter: false }).press_enter, false);
  assert.equal(extractAndValidateAction({ action: 'type', ref: 1, text: 'hi', press_enter: true }).press_enter, true);
  assert.equal(extractAndValidateAction({ action: 'type', ref: 1, text: 'hi', press_enter: null }).press_enter, null);
  assert.equal(extractAndValidateAction({ action: 'scroll', direction: 'down', amount: null, reason: 'scroll' }).amount, null);
});

test('scroll amount accepts only positive integers or positive integer strings', () => {
  for (const amount of ['500px', 'abc', '', ' ', '\t', '1.5', '1e3', '0', '-100', '99999999999999999999999', 0, -100, 1.5, true, [], {}]) {
    const scroll = { action: 'scroll', direction: 'down', amount, reason: 'scroll' };
    for (const input of [
      scroll,
      { action: 'scroll', args: { direction: 'down', amount }, reason: 'scroll' },
      { action: 'batch', actions: [structuredClone(scroll), { action: 'click', ref: 2 }], reason: 'batch' },
      { structured_output: structuredClone(scroll) },
      JSON.stringify(scroll),
    ]) {
      assert.throws(() => extractAndValidateAction(input), /"amount" to be a positive integer/, String(amount));
    }
  }
  for (const amount of [1, 500, '500']) {
    assert.equal(extractAndValidateAction({ action: 'scroll', direction: 'down', amount, reason: 'scroll' }).amount, amount);
  }
});

test('typed args are checked only for the actions that read them', () => {
  const click = extractAndValidateAction({ action: 'click', ref: 1, press_enter: 'false', amount: '500px', reason: 'click' });
  assert.equal(click.action, 'click');
  assert.equal(click.ref, 1);
  const type = extractAndValidateAction({ action: 'type', ref: 1, text: 'hi', amount: '500px', press_enter: false, reason: 'type' });
  assert.equal(type.press_enter, false);
  const scroll = extractAndValidateAction({ action: 'scroll', direction: 'down', press_enter: 'false', reason: 'scroll' });
  assert.equal(scroll.direction, 'down');
});
