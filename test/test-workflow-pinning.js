import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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

function findNonHostedRunners(lines) {
  return lines.flatMap(({ location, text }) => {
    const match = text.match(/^\s*(?:runs-on|"runs-on"|'runs-on')\s*:\s*(.*)$/);
    if (!match || /^(?:ubuntu|windows|macos)-(?:latest|\d+(?:\.\d+)?)\s*(?:#.*)?$/.test(match[1])) return [];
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

test('workflow jobs use only GitHub-hosted runners', () => {
  const violations = workflowFiles().flatMap((file) => findNonHostedRunners(linesOf(file)));
  assert.deepStrictEqual(violations, [], 'workflow jobs must use GitHub-hosted runners');
});

test('runner guard detects quoted and unquoted self-hosted labels', () => {
  const lines = [
    'runs-on: [self-hosted, free-tier-amd-2]',
    '"runs-on": self-hosted',
    "'runs-on': self-hosted",
    'runs-on: ubuntu-24.04',
  ].map((text, index) => ({ location: `sample.yml:${index + 1}`, text }));
  assert.deepStrictEqual(findNonHostedRunners(lines), lines.slice(0, 3).map(({ location, text }) => `${location}: ${text}`));
});

test('remote download guard reports curl and PowerShell downloaders', () => {
  const lines = [
    'run: curl -fsSL -o x https://example.com/x',
    'run: Invoke-WebRequest -Uri https://example.com/x -OutFile x',
    'run: irm https://example.com/x -OutFile x',
  ].map((text, index) => ({ location: `sample.yml:${index + 1}`, text }));
  assert.equal(findRemoteDownloads(lines).length, 3);
});
