import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..');
const WORKFLOW_DIR = path.join(ROOT, '.github', 'workflows');
const USES_LINE = /^\s*(?:-\s+)?uses:\s*["']?([^"'\s]+)/;
const SHA_PINNED_ACTION = /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/;
const REMOTE_DOWNLOAD = /\b(?:curl|wget|Invoke-WebRequest|Invoke-RestMethod|iwr|irm|Start-BitsTransfer|DownloadFile|DownloadString)\b/i;

function workflowFiles() {
  return fs.readdirSync(WORKFLOW_DIR)
    .filter((name) => /\.ya?ml$/.test(name))
    .map((name) => path.join(WORKFLOW_DIR, name));
}

function linesOf(file) {
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).map((text, index) => ({
    location: `${path.relative(ROOT, file)}:${index + 1}`,
    text,
  }));
}

function findRemoteDownloads(lines) {
  return lines.flatMap(({ location, text }) => (REMOTE_DOWNLOAD.test(text) ? [`${location}: ${text.trim()}`] : []));
}

const ALLOWED_RUNNERS = new Set([
  'ubuntu-latest',
  'free-tier-amd-2',
  '[self-hosted, Windows, X64]',
]);

function findDisallowedRunners(lines) {
  return lines.flatMap(({ location, text }) => {
    const match = text.match(/^\s*(?:runs-on|"runs-on"|'runs-on')\s*:\s*([^#]*?)\s*(?:#.*)?$/);
    if (!match) return [];
    const runner = match[1].trim();
    if (ALLOWED_RUNNERS.has(runner)) return [];
    return [`${location}: ${text.trim()}`];
  });
}

test('workflow actions are pinned to full commit SHAs', () => {
  const violations = workflowFiles().flatMap((file) => linesOf(file).flatMap(({ location, text }) => {
    const match = text.match(USES_LINE);
    if (!match || match[1].startsWith('./') || SHA_PINNED_ACTION.test(match[1])) return [];
    return [`${location}: ${match[1]}`];
  }));
  assert.deepStrictEqual(violations, [], 'actions must be pinned to a full commit SHA; mutable tags are not allowed');
});

test('workflows do not download remote files with curl, wget or PowerShell', () => {
  const violations = workflowFiles().flatMap((file) => findRemoteDownloads(linesOf(file)));
  assert.deepStrictEqual(violations, [], 'remote downloads are not allowed in workflows; use pinned tooling instead');
});

test('workflows only use allowed runners', () => {
  const violations = workflowFiles().flatMap((file) => findDisallowedRunners(linesOf(file)));
  assert.deepStrictEqual(violations, [], 'workflows must only use allowlisted runners');
});

test('runner guard detects disallowed runner labels', () => {
  const lines = [
    'runs-on: [self-hosted, free-tier-amd-2]',
    '"runs-on": self-hosted',
    "'runs-on': free-tier-amd-22",
    'runs-on: ubuntu-latest',
    'runs-on: free-tier-amd-2',
    'runs-on: [self-hosted, Windows, X64]',
  ].map((text, index) => ({ location: `sample.yml:${index + 1}`, text }));
  assert.deepStrictEqual(findDisallowedRunners(lines), lines.slice(0, 3).map(({ location, text }) => `${location}: ${text}`));
});

test('runner guard rejects block syntax rather than skipping its labels', () => {
  const lines = ['    runs-on: # runner labels', '      - self-hosted'].map((text, index) => ({
    location: `sample.yml:${index + 1}`,
    text,
  }));
  assert.deepStrictEqual(findDisallowedRunners(lines), ['sample.yml:1: runs-on: # runner labels']);
});

test('remote download guard reports curl and PowerShell downloaders', () => {
  const lines = [
    'run: curl -fsSL -o x https://example.com/x',
    'run: Invoke-WebRequest -Uri https://example.com/x -OutFile x',
    'run: irm https://example.com/x -OutFile x',
  ].map((text, index) => ({ location: `sample.yml:${index + 1}`, text }));
  assert.equal(findRemoteDownloads(lines).length, 3);
});

function getStepCondition(content, jobName, stepName) {
  const lines = content.split(/\r?\n/);
  let inJob = false;
  let inStep = false;
  for (const line of lines) {
    if (/^  [a-z0-9-]+:\s*$/.test(line)) {
      if (inJob) break;
      inJob = line.trim() === `${jobName}:`;
      inStep = false;
      continue;
    }
    if (!inJob) continue;
    const stepMatch = line.match(/^      - name:\s*(.+?)\s*$/);
    if (stepMatch) {
      if (inStep) break;
      inStep = stepMatch[1] === stepName;
      continue;
    }
    if (inStep) {
      const ifMatch = line.match(/^        if:\s*(.+?)\s*$/);
      if (ifMatch) return ifMatch[1];
    }
  }
  return null;
}

test('CI follow-up steps in security, test, and test-windows use success() instead of !cancelled()', () => {
  const content = fs.readFileSync(path.join(WORKFLOW_DIR, 'ci.yml'), 'utf8');
  const expectedSteps = [
    ['security', 'Scan dependencies with OSV-Scanner'],
    ['security', 'Verify security scans'],
    ['test', 'Run Chromium integration tests'],
    ['test', 'Verify test suites'],
    ['test-windows', 'Run Chromium integration tests'],
    ['test-windows', 'Verify test suites'],
  ];
  for (const [jobName, stepName] of expectedSteps) {
    assert.equal(
      getStepCondition(content, jobName, stepName),
      '${{ success() }}',
      `${jobName} -> ${stepName} must use \${{ success() }}`,
    );
  }
});
