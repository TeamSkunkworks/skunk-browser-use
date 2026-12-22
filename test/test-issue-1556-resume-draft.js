import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { decideResumeDraft } from '../extension/ui/resume-draft.js';

test('pre-pause draft is kept and not sent when resume has no edit', () => {
  const decision = decideResumeDraft('next request', 'next request');
  assert.equal(decision.note, '');
  assert.equal(decision.composer, 'next request');
});

test('appended pause guidance is the suffix and the pre-pause draft is restored', () => {
  const decision = decideResumeDraft('next request', 'next request\nskip the login');
  assert.equal(decision.note, '\nskip the login');
  assert.equal(decision.composer, 'next request');
});

test('a whitespace-only suffix is not guidance', () => {
  const decision = decideResumeDraft('next request', 'next request   \n');
  assert.equal(decision.note, '');
  assert.equal(decision.composer, 'next request');
});

test('replacing the draft with whitespace is not guidance', () => {
  const decision = decideResumeDraft('next request', '   \n\t');
  assert.equal(decision.note, '');
  assert.equal(decision.composer, 'next request');
});

test('whitespace shorter than a whitespace draft is not guidance', () => {
  const decision = decideResumeDraft('  ', ' ');
  assert.equal(decision.note, '');
  assert.equal(decision.composer, '  ');
});

test('replacing the field sends the replacement and restores the original draft', () => {
  const decision = decideResumeDraft('next request', 'look at the footer instead');
  assert.equal(decision.note, 'look at the footer instead');
  assert.equal(decision.composer, 'next request');
});

test('guidance typed into an empty composer is sent and the composer ends empty', () => {
  const decision = decideResumeDraft('', 'check the modal');
  assert.equal(decision.note, 'check the modal');
  assert.equal(decision.composer, '');
});

test('an empty composer and empty snapshot resume with no note', () => {
  const decision = decideResumeDraft('', '');
  assert.equal(decision.note, '');
  assert.equal(decision.composer, '');
});

test('continue, keyboard resume, and no-guidance resume use decideResumeDraft', () => {
  const runSource = readFileSync(new URL('../extension/ui/run-controller.js', import.meta.url), 'utf8');
  const slashSource = readFileSync(new URL('../extension/ui/slash-batch-controller.js', import.meta.url), 'utf8');
  const entrySource = readFileSync(new URL('../extension/sidepanel.js', import.meta.url), 'utf8');
  assert.match(runSource, /import \{ decideResumeDraft \} from '\.\.\/ui\/resume-draft\.js'/);
  const resume = runSource.match(/function resumeCurrentExecution\(\) \{[\s\S]*?\n  \}/);
  assert.ok(resume, 'resumeCurrentExecution missing');
  assert.match(resume[0], /decideResumeDraft\(/);
  assert.match(resume[0], /state\.currentAgentLoop\.resume\(decision\.note\)/);
  assert.match(resume[0], /dom\.promptInput\.value = decision\.composer/);
  assert.match(resume[0], /if \(decision\.note\) state\.composerShortcut = null/);
  assert.match(entrySource, /if \(dom\.btnResume\) dom\.btnResume\.onclick = api\.resumeCurrentExecution/);
  assert.match(slashSource, /if \(state\.currentAgentLoop\?\.isPaused\) \{\r?\n\s*api\.resumeCurrentExecution\(\);/);
});
