import assert from 'node:assert/strict';
import { test } from 'node:test';
import { elementDeltaBlock, observationElementsBlock } from '../bridge/backends/observation-builder.js';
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

test('unmatched quotes in options preserve observation line boundaries', () => {
  const line = '[1] combobox "Monitor" options=24" Monitor';
  const unnumbered = 'button "No ref"';
  assert.equal(observationElementsBlock([
    { region: 'main', line }, { region: 'main', line: unnumbered },
  ]), `[main]\n${line}\n${unnumbered}`);
  assert.equal(elementDeltaBlock({ changed: [`${line} region=main`], gone: [2] }), `${line} region=main\ngone: 2`);
});

test('observationElementsBlock and elementDeltaBlock coerce non-string lines safely', () => {
  assert.equal(observationElementsBlock([{ region: null, line: null }, { region: 42, line: undefined }]), '[42]');
  assert.equal(elementDeltaBlock({ changed: [null, 123], gone: [] }), '123');
});
