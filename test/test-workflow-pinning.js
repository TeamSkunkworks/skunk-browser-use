import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..');
const WORKFLOW_DIR = path.join(ROOT, '.github', 'workflows');
const USES_LINE = /^\s*(?:-\s+)?uses:\s*["']?([^"'\s]+)/;
const SHA_PINNED_ACTION = /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/;
const REMOTE_DOWNLOAD = /\b(?:curl|wget|Invoke-WebRequest|Invoke-RestMethod|iwr|irm|Start-BitsTransfer|DownloadFile|DownloadString)\b/i;
const RUN_REMOTE_DOWNLOAD = /\b(?:urllib\.request|requests\.get|http\.client)\b|\bfetch\s*\(/i;
const PINNED_SHA256_DOWNLOAD_ALLOWLIST = new Set([
  '.github/workflows/omp-pr-review.yml::Install pinned OMP binary (verified)',
]);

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

function extractRunBlocks(lines) {
  const blocks = [];
  let stepName = '';
  for (let i = 0; i < lines.length; i += 1) {
    const { location, text } = lines[i];
    const filePath = location.replace(/:\d+$/, '').replaceAll('\\', '/');
    if (/^  [a-z0-9-]+:\s*$/.test(text)) {
      stepName = '';
      continue;
    }
    const nameMatch = text.match(/^\s*-\s+name:\s*['"]?(.+?)['"]?\s*$/);
    if (nameMatch) {
      stepName = nameMatch[1];
      continue;
    }
    if (/^\s*-\s+(?:id|uses):/.test(text)) {
      stepName = '';
      continue;
    }
    const trimmed = text.trim();
    const isListItem = trimmed.startsWith('- ');
    const afterList = isListItem ? trimmed.slice(2).trimStart() : trimmed;
    if (!afterList.startsWith('run:')) continue;

    if (isListItem) stepName = '';
    const runValue = afterList.slice(4).replace(/#.*$/, '').trim();
    if (/^[|>][-+]?$/.test(runValue)) {
      const runIndent = text.length - text.trimStart().length;
      const blockLines = [];
      let j = i + 1;
      for (; j < lines.length; j += 1) {
        const candidate = lines[j].text;
        if (candidate.trim().length === 0) {
          blockLines.push(lines[j]);
          continue;
        }
        const indent = candidate.length - candidate.trimStart().length;
        if (indent <= runIndent) break;
        blockLines.push(lines[j]);
      }
      blocks.push({ filePath, stepName, lines: blockLines });
      i = j - 1;
      continue;
    }
    if (runValue.length > 0) {
      blocks.push({ filePath, stepName, lines: [lines[i]] });
    }
  }
  return blocks;
}

function collectPinnedSha256EnvVars(lines) {
  const vars = new Set();
  const scopedKeys = new Set();
  let inWorkflowEnv = false;
  for (const { text } of lines) {
    if (/^\s*#/.test(text)) continue;
    if (/^\S/.test(text)) {
      inWorkflowEnv = /^env:\s*(?:#.*)?$/.test(text);
      continue;
    }
    const match = text.match(/^(\s+)([A-Z][A-Z0-9_]*SHA256[A-Z0-9_]*):\s*(.*?)\s*(?:#.*)?$/);
    if (!match) continue;
    const [, indent, key, rawValue] = match;
    const value = rawValue.replace(/^['"]|['"]$/g, '');
    if (inWorkflowEnv && indent.length === 2 && /^[0-9a-f]{64}$/i.test(value)) {
      vars.add(key);
    } else {
      scopedKeys.add(key);
    }
  }
  for (const key of scopedKeys) vars.delete(key);
  return vars;
}

function hasPinnedSha256Verification(blockText, pinnedSha256EnvVars) {
  const computesSha256 = /\bhashlib\.sha256\b|\bsha256sum\b|\bshasum\s+-a\s+256\b/.test(blockText);
  const comparesDigest = /\bif\s+not\s+hmac\.compare_digest\s*\(|\bsha256sum\s+-c\b/.test(blockText);
  if (!computesSha256 || !comparesDigest) return false;
  const referencedVars = new Set(
    Array.from(
      blockText.matchAll(/\$(?:\{([A-Z][A-Z0-9_]*)\}|([A-Z][A-Z0-9_]*)\b)/g),
      (match) => match[1] ?? match[2],
    ),
  );
  return [...pinnedSha256EnvVars].some((name) => referencedVars.has(name));
}

function findRemoteDownloads(lines) {
  const violations = [];
  const seen = new Set();
  for (const { location, text } of lines) {
    if (REMOTE_DOWNLOAD.test(text)) {
      seen.add(location);
      violations.push(`${location}: ${text.trim()}`);
    }
  }

  const pinnedSha256EnvVars = collectPinnedSha256EnvVars(lines);

  for (const block of extractRunBlocks(lines)) {
    const blockText = block.lines.map((entry) => entry.text).join('\n');
    const allowKey = `${block.filePath}::${block.stepName}`;
    const allowed = PINNED_SHA256_DOWNLOAD_ALLOWLIST.has(allowKey)
      && hasPinnedSha256Verification(blockText, pinnedSha256EnvVars);
    if (allowed) continue;
    for (const { location, text } of block.lines) {
      if (!seen.has(location) && RUN_REMOTE_DOWNLOAD.test(text)) {
        seen.add(location);
        violations.push(`${location}: ${text.trim()}`);
      }
    }
  }

  return violations;
}

const ALLOWED_RUNNERS = new Set([
  'ubuntu-latest',
  'windows-latest',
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

test('workflows do not perform unverified remote downloads', () => {
  const violations = workflowFiles().flatMap((file) => findRemoteDownloads(linesOf(file)));
  assert.deepStrictEqual(violations, [], 'remote downloads are not allowed in workflows unless allowlisted with a pinned SHA-256 check');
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
    'runs-on: windows-latest',
    'runs-on: [self-hosted, Windows, X64]',
    'runs-on: free-tier-amd-2',
    'runs-on: macos-latest',
  ].map((text, index) => ({ location: `sample.yml:${index + 1}`, text }));
  assert.deepStrictEqual(
    findDisallowedRunners(lines),
    [lines[0], lines[1], lines[2], lines[5], lines[6], lines[7]].map(({ location, text }) => `${location}: ${text}`),
  );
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

test('remote download guard flags urllib, requests, http.client, and fetch in run blocks', () => {
  const toLines = (filePath, text) => text.split('\n').map((line, index) => ({
    location: `${filePath}:${index + 1}`,
    text: line,
  }));
  const unverified = `jobs:
  build:
    steps:
      - name: Checkout
        with:
          fetch-depth: 0
      - name: Fetch via urllib
        run: |
          python3 -c "import urllib.request; urllib.request.urlopen('https://example.com')"
      - name: Fetch via requests
        run: python3 -c "import requests; requests.get('https://example.com')"
      - name: Fetch via http.client
        run: python3 -c "import http.client; http.client.HTTPSConnection('example.com')"
      - name: Fetch via node
        run: node -e "fetch('https://example.com')"`;
  assert.equal(findRemoteDownloads(toLines('sample.yml', unverified)).length, 4);
});

test('remote download guard allows allowlisted step only when paired with pinned SHA-256 verification', () => {
  const digest = 'a'.repeat(64);
  const toLines = (text) => text.split('\n').map((line, index) => ({
    location: `.github/workflows/omp-pr-review.yml:${index + 1}`,
    text: line,
  }));
  const verified = `env:
  OMP_RELEASE_SHA256: '${digest}'
jobs:
  review:
    steps:
      - name: Install pinned OMP binary (verified)
        run: |
          python3 - "$OMP_RELEASE_SHA256" <<'PYEOF'
          import hashlib, hmac, urllib.request
          digest = hashlib.sha256(urllib.request.urlopen("https://example.com").read()).hexdigest()
          if not hmac.compare_digest(digest, "$OMP_RELEASE_SHA256"):
              raise SystemExit("SHA-256 mismatch")
          PYEOF`;
  const missingShaEnv = `jobs:
  review:
    steps:
      - name: Install pinned OMP binary (verified)
        run: |
          python3 - "$OMP_RELEASE_SHA256" <<'PYEOF'
          import hashlib, hmac, urllib.request
          digest = hashlib.sha256(urllib.request.urlopen("https://example.com").read()).hexdigest()
          if not hmac.compare_digest(digest, "$OMP_RELEASE_SHA256"):
              raise SystemExit("SHA-256 mismatch")
          PYEOF`;
  const missingHashCheck = `env:
  OMP_RELEASE_SHA256: '${digest}'
jobs:
  review:
    steps:
      - name: Install pinned OMP binary (verified)
        run: |
          python3 - <<'PYEOF'
          import urllib.request
          urllib.request.urlopen("https://example.com").read()
          PYEOF`;

  assert.deepStrictEqual(findRemoteDownloads(toLines(verified)), []);
  const windowsLines = toLines(verified).map((line) => ({
    ...line,
    location: line.location.replaceAll('/', '\\'),
  }));
  assert.deepStrictEqual(findRemoteDownloads(windowsLines), []);
  const hashOnly = verified.replace(
    'if not hmac.compare_digest(digest, "$OMP_RELEASE_SHA256"):\n              raise SystemExit("SHA-256 mismatch")',
    'print(digest, "$OMP_RELEASE_SHA256")',
  );
  assert.ok(findRemoteDownloads(toLines(hashOnly)).length > 0);
  const ignoredComparison = hashOnly.replace('print(digest, "$OMP_RELEASE_SHA256")', 'hmac.compare_digest(digest, "$OMP_RELEASE_SHA256")');
  assert.ok(findRemoteDownloads(toLines(ignoredComparison)).length > 0);
  const withTopLevelComment = verified.replace('env:\n', 'env:\n# pinned release digest\n');
  assert.deepStrictEqual(findRemoteDownloads(toLines(withTopLevelComment)), []);
  const prefixMismatchVar = verified.replaceAll('$OMP_RELEASE_SHA256', '$OMP_RELEASE_SHA256_EXTRA');
  assert.ok(findRemoteDownloads(toLines(prefixMismatchVar)).length > 0);
  const otherJobHash = missingShaEnv + `
  other-job:
    env:
      OMP_RELEASE_SHA256: '${digest}'`;
  assert.ok(findRemoteDownloads(toLines(otherJobHash)).length > 0);
  const overriddenHash = verified.replace('  review:', '  review:\n    env:\n      OMP_RELEASE_SHA256: ${{ vars.EXPECTED }}');
  assert.ok(findRemoteDownloads(toLines(overriddenHash)).length > 0);
  const inlineDigest = missingShaEnv.replaceAll('"$OMP_RELEASE_SHA256"', `"${digest}"`);
  assert.ok(findRemoteDownloads(toLines(inlineDigest)).length > 0);
  assert.ok(findRemoteDownloads(toLines(missingShaEnv)).length > 0);
  assert.ok(findRemoteDownloads(toLines(missingHashCheck)).length > 0);
});

test('omp-pr-review workflow verifies pinned binary SHA-256 without mutable raw install.sh', () => {
  const content = fs.readFileSync(path.join(WORKFLOW_DIR, 'omp-pr-review.yml'), 'utf8');
  const runScript = getStepRun(content, 'review', 'Install pinned OMP binary (verified)');
  assert.ok(runScript.length > 0, 'Install pinned OMP binary (verified) step run script must exist');

  assert.doesNotMatch(
    runScript,
    /raw\.githubusercontent\.com\/[^/\s]+\/[^/\s]+\/v\$\{?OMP_VERSION\}?/,
    'must not fetch from a mutable v${OMP_VERSION} raw GitHub URL',
  );
  assert.doesNotMatch(
    runScript,
    /\bsh\s+["']?\$install_file["']?/,
    'must not execute an unverified downloaded shell installer',
  );

  const shaEnvMatch = content.match(/^\s*OMP_RELEASE_SHA256:\s*['"]([0-9a-f]{64})['"]\s*$/m);
  assert.ok(shaEnvMatch, 'workflow must pin a hardcoded 64-hex OMP_RELEASE_SHA256 in env');

  const shaCheckIndex = runScript.indexOf('hashlib.sha256()');
  const compareIndex = runScript.indexOf('hmac.compare_digest');
  const chmodIndex = runScript.indexOf('chmod +x');
  const versionIndex = runScript.indexOf('--version');
  const pathIndex = runScript.indexOf('GITHUB_PATH');

  assert.ok(shaCheckIndex >= 0, 'install step must compute SHA-256 digest');
  assert.ok(compareIndex > shaCheckIndex, 'install step must compare computed SHA-256 digest');
  assert.match(runScript, /"\$OMP_RELEASE_SHA256"/, 'install step must pass OMP_RELEASE_SHA256 to verifier');
  assert.ok(chmodIndex > compareIndex, 'chmod +x must happen only after SHA-256 verification');
  assert.ok(versionIndex > chmodIndex, 'omp --version must run after installing verified binary');
  assert.ok(pathIndex > versionIndex, 'GITHUB_PATH must be updated only after version verification');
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

const TRUFFLEHOG_USES = /^(\s*)-\s+(?:name|id|uses):/;
const TRUFFLEHOG_ACTION_LINE = /^\s*(?:-\s+)?uses:\s*["']?trufflesecurity\/trufflehog@[0-9a-f]{40}["']?\s*(?:#\s*v(\d+\.\d+\.\d+)\s*)?$/;
const PINNED_IMAGE_VERSION = /^(\d+\.\d+\.\d+)@sha256:[0-9a-f]{64}$/;

function findTrufflehogVersionViolations(lines) {
  const violations = [];
  for (let i = 0; i < lines.length; i += 1) {
    const match = lines[i].text.match(TRUFFLEHOG_ACTION_LINE);
    if (!match) continue;
    const expectedVersion = match[1];
    const stepLocation = lines[i].location;
    let inWith = false;
    let withIndent = -1;
    let versionLine = null;
    for (let j = i + 1; j < lines.length; j += 1) {
      const text = lines[j].text;
      if (/^\s*$/.test(text) || /^\s*#/.test(text)) continue;
      if (TRUFFLEHOG_USES.test(text) || /^\s{0,4}\S/.test(text)) break;
      const indent = text.match(/^\s*/)[0].length;
      if (inWith && indent <= withIndent) {
        inWith = false;
      }
      if (/^\s+with:\s*$/.test(text)) {
        inWith = true;
        withIndent = indent;
        continue;
      }
      if (inWith) {
        const versionMatch = text.match(/^\s+version:\s*["']?([^"'\s#]+)["']?\s*(?:#.*)?$/);
        if (versionMatch) {
          versionLine = { location: lines[j].location, value: versionMatch[1] };
          break;
        }
      }
    }
    if (!expectedVersion) {
      violations.push(`${stepLocation}: missing # vX.Y.Z version comment on trufflesecurity/trufflehog`);
      continue;
    }
    if (!versionLine) {
      violations.push(`${stepLocation}: missing with.version pinned to ${expectedVersion}@sha256:...`);
      continue;
    }
    const pinnedMatch = versionLine.value.match(PINNED_IMAGE_VERSION);
    if (!pinnedMatch) {
      violations.push(`${versionLine.location}: with.version must be pinned with @sha256 digest (got ${versionLine.value})`);
    } else if (pinnedMatch[1] !== expectedVersion) {
      violations.push(`${versionLine.location}: with.version ${pinnedMatch[1]} does not match action version ${expectedVersion}`);
    }
  }
  return violations;
}

test('trufflehog action pins with.version to the matching version and sha256 digest', () => {
  const violations = workflowFiles().flatMap((file) => findTrufflehogVersionViolations(linesOf(file)));
  assert.deepStrictEqual(violations, [], 'trufflesecurity/trufflehog must pin with.version to the matching action version and @sha256 digest');
});

test('trufflehog guard catches mutable tags, mismatched versions, and missing version', () => {
  const digest = 'a'.repeat(64);
  const toLines = (text) => text.split('\n').map((line, index) => ({
    location: `sample.yml:${index + 1}`,
    text: line,
  }));
  const valid = `      - name: Scan
        uses: trufflesecurity/trufflehog@1b6c76a75e7c73c7b84fab503cc15fe4d3b1a821 # v3.100.2
        with:
          version: 3.100.2@sha256:${digest}`;
  const mutable = `      - name: Scan
        uses: trufflesecurity/trufflehog@1b6c76a75e7c73c7b84fab503cc15fe4d3b1a821 # v3.100.2
        with:
          version: 3.100.2`;
  const mismatched = `      - name: Scan
        uses: trufflesecurity/trufflehog@1b6c76a75e7c73c7b84fab503cc15fe4d3b1a821 # v3.100.2
        with:
          version: 3.100.1@sha256:${digest}`;
  const missing = `      - name: Scan
        uses: trufflesecurity/trufflehog@1b6c76a75e7c73c7b84fab503cc15fe4d3b1a821 # v3.100.2
        with:
          base: main`;

  assert.deepStrictEqual(findTrufflehogVersionViolations(toLines(valid)), []);
  assert.equal(findTrufflehogVersionViolations(toLines(mutable)).length, 1);
  assert.equal(findTrufflehogVersionViolations(toLines(mismatched)).length, 1);
  assert.equal(findTrufflehogVersionViolations(toLines(missing)).length, 1);
});

function getStepRun(content, jobName, stepName) {
  const lines = content.split(/\r?\n/);
  let inJob = false;
  let inStep = false;
  let inRun = false;
  let runIndent = null;
  let blockIndent = null;
  const runLines = [];
  for (const line of lines) {
    if (/^  [a-z0-9-]+:\s*$/.test(line)) {
      if (inJob) break;
      inJob = line.trim() === `${jobName}:`;
      inStep = false;
      inRun = false;
      runIndent = null;
      blockIndent = null;
      continue;
    }
    if (!inJob) continue;
    const stepMatch = line.match(/^      - name:\s*(.+?)\s*$/);
    if (stepMatch) {
      if (inStep) break;
      inStep = stepMatch[1] === stepName;
      inRun = false;
      runIndent = null;
      blockIndent = null;
      continue;
    }
    if (!inStep) continue;
    if (!inRun) {
      const runHeader = line.match(/^(\s+)run:\s*\|[-+]?\s*$/);
      if (runHeader) {
        inRun = true;
        runIndent = runHeader[1].length;
      }
      continue;
    }
    if (line.length === 0) {
      runLines.push('');
      continue;
    }
    const lineIndent = line.match(/^\s*/)[0].length;
    if (blockIndent === null) {
      if (lineIndent <= runIndent) break;
      blockIndent = lineIndent;
    } else if (lineIndent < blockIndent) {
      break;
    }
    runLines.push(line.slice(blockIndent));
  }
  return runLines.join('\n');
}

test('CI changes job does not hide git diff failures behind process substitution', () => {
  const content = fs.readFileSync(path.join(WORKFLOW_DIR, 'ci.yml'), 'utf8');
  const runScript = getStepRun(content, 'changes', 'Detect changed paths');
  assert.ok(runScript.length > 0, 'Detect changed paths step run script must exist');
  assert.doesNotMatch(
    runScript,
    /<\s*<\(\s*git\b/,
    'git diff must not run inside process substitution where set -eo pipefail ignores its exit code',
  );
  const mktempMatch = runScript.match(/^([a-zA-Z_][a-zA-Z0-9_]*)="\$\(mktemp\)"$/m);
  assert.ok(mktempMatch, 'Detect changed paths step must allocate a temp file with mktemp');
  const tempVar = mktempMatch[1];
  const trapPattern = new RegExp(`trap\\s+(['"])(?:(?!\\1).)*rm\\s+-f\\s+(?:(?!\\1).)*\\$\\{?${tempVar}\\}?(?:(?!\\1).)*\\1\\s+EXIT`);
  assert.match(runScript, trapPattern, 'temp file must be cleaned up with an EXIT trap');
  const diffPattern = new RegExp(`git\\s+-c\\s+core\\.quotepath=false\\s+diff\\s+--name-only\\s+-z\\s+--no-renames\\s+[^>]+>\\s*"\\$\\{?${tempVar}\\}?"`);
  const diffMatch = diffPattern.exec(runScript);
  assert.ok(diffMatch, 'git diff -z output must be redirected into the temp file');
  const loopPattern = new RegExp(`while\\s+IFS=\\s+read\\s+-r\\s+-d\\s+''\\s+file;\\s*do[\\s\\S]*done\\s*<\\s*"\\$\\{?${tempVar}\\}?"`);
  const loopMatch = loopPattern.exec(runScript);
  assert.ok(loopMatch, 'while loop must read NUL-delimited paths from the same temp file');
  assert.ok(mktempMatch.index < diffMatch.index, 'mktemp must run before git diff');
  assert.ok(diffMatch.index < loopMatch.index, 'git diff must complete before the while loop reads its output');
});

function getStepBlock(content, jobName, stepName) {
  const lines = content.split(/\r?\n/);
  let inJob = false;
  let inStep = false;
  const block = [];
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
    if (inStep) block.push(line);
  }
  return block.join('\n');
}

test('OMP PR review passes no zero-cost cap and uses xhigh thinking', () => {
  const content = fs.readFileSync(path.join(WORKFLOW_DIR, 'omp-pr-review.yml'), 'utf8');
  assert.match(content, /OMP_THINKING: 'xhigh'/, 'OMP thinking must stay xhigh');
  assert.match(content, /OMP_TIMEOUT_SECONDS: '900'/, 'OMP runtime must stay bounded');
  const step = getStepBlock(content, 'review', 'Run OMP review in isolated read-only mode');
  assert.ok(step, 'OMP review step must exist');
  assert.match(step, /--thinking "\$OMP_THINKING"/, 'OMP must use the configured thinking level');
  assert.match(step, /OMP_MAX_TIME="\$OMP_TIMEOUT_SECONDS"/, 'OMP timeout must use the configured shell variable');
  assert.match(step, /--max-time "\$OMP_MAX_TIME"/, 'OMP must be bounded by --max-time');
  assert.doesNotMatch(step, /--max-cost/, 'OMP must not be given a cost cap: v19.8.15 rejects non-positive values');
  assert.doesNotMatch(step, /OMP_MAX_COST/, 'OMP_MAX_COST must not be passed to the review step');
  assert.match(step, /timeout "\$\{OMP_MAX_TIME\}"/, 'OMP must be bounded by an outer timeout');
});

test('OMP PR review renders the schema-validated yield result instead of posting raw stdout', () => {
  const content = fs.readFileSync(path.join(WORKFLOW_DIR, 'omp-pr-review.yml'), 'utf8');
  const step = getStepBlock(content, 'review', 'Run OMP review in isolated read-only mode');
  assert.ok(step, 'OMP review step must exist');
  assert.match(step, /> "\$workdir\/review\.json"/, 'schema output must be captured as JSON');
  assert.match(step, /jq -es '[\s\S]*length == 1/, 'exactly one structured output must be validated before rendering');
  assert.match(step, /\.summary \| type == "string" and length > 0/, 'summary must be a nonempty string');
  assert.match(step, /\.findings \| type == "array" and length <= 20 and all\(\.\[\];/, 'each finding must be validated');
  assert.match(step, /\.message \| type == "string" and length > 0/, 'finding messages must be nonempty strings');
  assert.match(step, /jq -r/, 'structured output must be rendered into a comment');
  assert.match(step, /> "\$workdir\/review\.md"/, 'rendered comment must go to the publish step');
  assert.doesNotMatch(step, /--output-schema "\$workdir\/review-schema\.json" \\?\s*\n?\s*< "\$prompt_file" > "\$workdir\/review\.md"/, 'raw stdout must not be published directly');
});

test('OMP PR review disables workflow commands while logging model stderr', () => {
  const content = fs.readFileSync(path.join(WORKFLOW_DIR, 'omp-pr-review.yml'), 'utf8');
  const step = getStepBlock(content, 'review', 'Run OMP review in isolated read-only mode');
  assert.match(step, /stop_token="\$\(cat \/proc\/sys\/kernel\/random\/uuid\)"/);
  assert.match(step, /echo "::stop-commands::\$stop_token"[\s\S]*tail -c 2000 "\$workdir\/review\.err"[\s\S]*printf '\\n::%s::\\n' "\$stop_token"/);
});

test('OMP PR review isolates its config home from the runner home', () => {
  const content = fs.readFileSync(path.join(WORKFLOW_DIR, 'omp-pr-review.yml'), 'utf8');
  const credential = getStepBlock(content, 'review', 'Require isolated OMP profile and Stencil credential');
  assert.ok(credential, 'credential step must exist');
  assert.match(credential, /HOME: \$\{\{ runner\.temp \}\}\/omp-home/, 'credential check must use an isolated HOME');
  assert.match(credential, /export PI_CONFIG_DIR=omp-review/, 'credential check must use an isolated config dir');
  const run = getStepBlock(content, 'review', 'Run OMP review in isolated read-only mode');
  assert.match(run, /HOME: \$\{\{ runner\.temp \}\}\/omp-home/, 'review must use an isolated HOME');
  assert.match(run, /export PI_CONFIG_DIR=omp-review/, 'review must use an isolated config dir');
});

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
