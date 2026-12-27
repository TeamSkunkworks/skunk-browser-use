import assert from 'node:assert/strict';
import { test } from 'node:test';
import { diffElementLines, elementDeltaText, elementLineMap } from '../bridge/backends/element-delta.js';

test('element deltas identify transitions into and out of a region', () => {
  const entry = { ref: 1, line: '[1] button "Home"' };
  const nav = elementLineMap([{ ...entry, region: 'nav' }]);
  const ungrouped = elementLineMap([{ ...entry, region: '' }]);

  assert.equal(elementDeltaText(diffElementLines(nav, ungrouped)), '[1] button "Home" region=no region');
  assert.equal(elementDeltaText(diffElementLines(ungrouped, nav)), '[1] button "Home" region=nav');
  assert.equal(elementDeltaText(diffElementLines(ungrouped, ungrouped)), '');
});

test('new ungrouped elements identify their region and removed elements retain their ref', () => {
  const empty = elementLineMap([]);
  const ungrouped = elementLineMap([{ ref: 1, line: '[1] button "Home"' }]);

  assert.equal(elementDeltaText(diffElementLines(empty, ungrouped)), '[1] button "Home" region=no region');
  assert.equal(elementDeltaText(diffElementLines(ungrouped, empty)), 'gone: 1');
});
