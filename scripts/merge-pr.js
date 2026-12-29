import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const CI_WORKFLOW = '.github/workflows/ci.yml';
const SECURITY_CHECK = 'security';
const REPO_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA = /^[0-9a-f]{40}$/;
const BILLING_NOTE = '결제 실패 또는 지출 한도로 작업이 시작되지 않았습니다.';
const PAGE_SIZE = 100;
const MAX_PAGES = 30;
const MERGE_SCRIPT = 'scripts/merge-pr.js';
const PACKAGE_JSON = 'package.json';
const CI_PACKAGE_SCRIPTS = [
  'prelint', 'lint', 'postlint',
  'pretest', 'test', 'posttest',
  'pretest:chromium', 'test:chromium', 'posttest:chromium',
  'pretest:coverage', 'test:coverage', 'posttest:coverage',
  'preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare',
];
const MAIN_REF = 'main';
const PRODUCT_PATH = /^(?:bridge|extension)\//;
const TRUST_BASENAME = /^(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|\.npmrc|binding\.gyp|eslint\.config\.[^/]+|eslint-suppressions\.json)$/i;
const MANUAL_INSTALL = '자동 머지를 중단합니다. README의 최초 설치 절차에 따라 저장소 관리자가 직접 검토하고 머지하세요.';

function usageError(message) {
  const error = new Error(message);
  error.usage = true;
  return error;
}

function scalar(value) {
  const trimmed = String(value).trim();
  const quoted = trimmed.match(/^('(?:[^']|'')*'|"(?:[^"\\]|\\.)*")/);
  if (quoted) {
    const suffix = trimmed.slice(quoted[1].length);
    if (suffix && !/^[ \t]+#/.test(suffix)) {
      throw new Error(`따옴표 값 뒤에 읽을 수 없는 내용이 있습니다: ${trimmed}`);
    }
    const raw = quoted[1].slice(1, -1);
    return quoted[1].startsWith("'")
      ? raw.replace(/''/g, "'")
      : raw.replace(/\\(.)/g, (_, ch) => {
        if (ch === '"' || ch === '\\') return ch;
        throw new Error(`지원하지 않는 이중 따옴표 이스케이프입니다: \\${ch}`);
      });
  }
  return trimmed.replace(/[ \t]+#.*$/, '').trimEnd();
}

function assertRepo(repo) {
  if (typeof repo !== 'string' || !REPO_NAME.test(repo)) throw new Error('저장소 이름이 올바르지 않습니다.');
  if (repo.split('/').some((part) => part === '.' || part === '..')) throw new Error('저장소 이름이 올바르지 않습니다.');
  return repo;
}

function assertSha(sha, label = 'HEAD SHA') {
  if (typeof sha !== 'string' || !SHA.test(sha)) throw new Error(`${label}가 올바르지 않습니다.`);
  return sha;
}

function parsePrReference(value) {
  const text = String(value).trim();
  const pull = text.match(/^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)\/?$/);
  const plain = text.match(/^#?(\d+)$/);
  const digits = pull?.[3] || plain?.[1];
  if (!digits) throw usageError('PR 번호가 아닙니다.');
  const number = Number(digits);
  if (!Number.isSafeInteger(number) || number < 1) throw usageError('PR 번호가 아닙니다.');
  return {
    number,
    repo: pull ? assertRepo(`${pull[1]}/${pull[2]}`) : null,
  };
}

export function parseArgs(argv) {
  let dryRun = false;
  let repo = null;
  let bootstrap = null;
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (arg === '--repo') {
      repo = argv[i + 1];
      i += 1;
      if (!repo || repo.startsWith('--')) throw usageError('저장소 이름이 올바르지 않습니다.');
      continue;
    }
    if (arg === '--bootstrap') {
      const token = argv[i + 1];
      i += 1;
      if (!token || token.startsWith('--')) throw usageError('bootstrap 확인 값이 필요합니다.');
      bootstrap = parseBootstrapToken(token);
      continue;
    }
    if (arg.startsWith('--')) throw usageError(`알 수 없는 옵션입니다: ${arg}`);
    positionals.push(arg);
  }
  if (positionals.length !== 1) throw usageError('PR 번호가 필요합니다.');
  if (repo) assertRepo(repo);
  const pull = parsePrReference(positionals[0]);
  if (repo && pull.repo && repo.toLowerCase() !== pull.repo.toLowerCase()) {
    throw usageError('PR URL의 저장소와 --repo가 다릅니다.');
  }
  return { number: pull.number, dryRun, repo: repo || pull.repo, bootstrap };
}

function parseBootstrapToken(value) {
  const match = /^([0-9a-f]{40}):([0-9a-f]{40})$/.exec(String(value || '').toLowerCase());
  if (!match) throw usageError('bootstrap 확인 값은 baseSHA:headSHA 형식이어야 합니다.');
  return { baseSha: match[1], headSha: match[2] };
}

function packageScripts(packageJson) {
  let parsed;
  try {
    parsed = JSON.parse(packageJson);
  } catch {
    throw new Error('package.json을 읽지 못했습니다.');
  }
  return parsed?.scripts;
}

export function mergeEntryPoint(packageJson) {
  return mergeEntry(packageScripts(packageJson));
}

function mergeEntry(scripts) {
  const entry = scripts?.merge;
  if (entry == null) return '';
  if (typeof entry !== 'string') throw new Error('package.json의 merge 진입점을 읽지 못했습니다.');
  return entry;
}

export function mergeCommand(repo, number, sha) {
  assertRepo(repo);
  assertSha(sha);
  if (!Number.isSafeInteger(number) || number < 1) throw new Error('PR 번호가 아닙니다.');
  return ['pr', 'merge', String(number), '--repo', repo, '--squash', '--match-head-commit', sha];
}

function classMatches(body, ch) {
  if (ch === '/') return false;
  for (let i = 0; i < body.length; i += 1) {
    if (i + 2 < body.length && body[i + 1] === '-') {
      if (ch >= body[i] && ch <= body[i + 2]) return true;
      i += 2;
      continue;
    }
    if (body[i] === ch) return true;
  }
  return false;
}

function tokenize(pattern) {
  const tokens = [];
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '*' && pattern[i + 1] === '*') {
      if (pattern[i + 2] === '/') {
        tokens.push({ t: 'dirs' });
        i += 2;
        continue;
      }
      tokens.push({ t: i + 2 === pattern.length ? 'reststar' : 'any' });
      i += 1;
      continue;
    }
    if (ch === '*') {
      tokens.push({ t: 'star' });
      continue;
    }
    if (ch === '?' || ch === '+') {
      const prev = tokens.pop();
      if (!prev || (prev.t !== 'lit' && prev.t !== 'class')) throw new Error(`패턴을 읽지 못했습니다: ${pattern}`);
      tokens.push({ t: ch === '?' ? 'opt' : 'plus', of: prev });
      continue;
    }
    if (ch === '[') {
      const end = pattern.indexOf(']', i + 1);
      const body = end === -1 ? '' : pattern.slice(i + 1, end);
      if (!body || /[^A-Za-z0-9-]/.test(body) || body.startsWith('-') || body.endsWith('-') || body.includes('--')) {
        throw new Error(`패턴을 읽지 못했습니다: ${pattern}`);
      }
      tokens.push({ t: 'class', body });
      i = end;
      continue;
    }
    if (ch === '\\') {
      if (i + 1 >= pattern.length) throw new Error(`패턴을 읽지 못했습니다: ${pattern}`);
      tokens.push({ t: 'lit', c: pattern[i + 1] });
      i += 1;
      continue;
    }
    tokens.push({ t: 'lit', c: ch });
  }
  return tokens;
}

function atomMatches(atom, ch) {
  if (ch == null) return false;
  if (atom.t === 'lit') return atom.c === ch;
  if (atom.t === 'class') return classMatches(atom.body, ch);
  return false;
}

function matchTokens(tokens, text, tokenIndex, textIndex) {
  if (tokenIndex === tokens.length) return textIndex === text.length;
  const token = tokens[tokenIndex];
  if (token.t === 'dirs') {
    if (matchTokens(tokens, text, tokenIndex + 1, textIndex)) return true;
    let cursor = textIndex;
    while (cursor < text.length) {
      const slash = text.indexOf('/', cursor);
      if (slash === -1) return false;
      if (matchTokens(tokens, text, tokenIndex + 1, slash + 1)) return true;
      cursor = slash + 1;
    }
    return false;
  }
  if (token.t === 'reststar') return tokenIndex === tokens.length - 1;
  if (token.t === 'any') {
    for (let cursor = textIndex; cursor <= text.length; cursor += 1) {
      if (matchTokens(tokens, text, tokenIndex + 1, cursor)) return true;
    }
    return false;
  }
  if (token.t === 'star') {
    if (matchTokens(tokens, text, tokenIndex + 1, textIndex)) return true;
    for (let cursor = textIndex; cursor < text.length && text[cursor] !== '/'; cursor += 1) {
      if (matchTokens(tokens, text, tokenIndex + 1, cursor + 1)) return true;
    }
    return false;
  }
  if (token.t === 'opt') {
    if (matchTokens(tokens, text, tokenIndex + 1, textIndex)) return true;
    return textIndex < text.length
      && atomMatches(token.of, text[textIndex])
      && matchTokens(tokens, text, tokenIndex + 1, textIndex + 1);
  }
  if (token.t === 'plus') {
    let cursor = textIndex;
    while (cursor < text.length && atomMatches(token.of, text[cursor])) {
      cursor += 1;
      if (matchTokens(tokens, text, tokenIndex + 1, cursor)) return true;
    }
    return false;
  }
  if (token.t === 'lit' || token.t === 'class') {
    return textIndex < text.length
      && atomMatches(token, text[textIndex])
      && matchTokens(tokens, text, tokenIndex + 1, textIndex + 1);
  }
  throw new Error('패턴을 읽지 못했습니다.');
}

export function matchGlob(pattern, text) {
  if (typeof pattern !== 'string' || typeof text !== 'string') return false;
  if (pattern.length === 0 || pattern.length > 1024 || text.length > 4096) return false;
  return matchTokens(tokenize(pattern), text, 0, 0);
}

export function matchesFilter(filePath, patterns) {
  let matched = false;
  for (const pattern of patterns) {
    if (pattern.startsWith('!')) {
      if (pattern.length < 2) throw new Error('빈 부정 패턴입니다.');
      if (matchGlob(pattern.slice(1), filePath)) matched = false;
      continue;
    }
    if (matchGlob(pattern, filePath)) matched = true;
  }
  return matched;
}

function isClassifiable(file) {
  if (typeof file !== 'string' || file.length === 0 || file.length > 4096) return false;
  if (file.includes('\\') || file.includes('\0') || file.startsWith('/') || file.includes('//')) return false;
  return file.split('/').every((part) => part.length > 0 && part !== '.' && part !== '..');
}

function codePathPatterns(ciYaml) {
  const match = ciYaml.match(/^\s*case "\$file" in\r?\n\s*([^\r\n]+)\)\r?\n\s*code=true\b/m);
  if (!match) throw new Error('changes 작업의 경로 필터를 읽지 못했습니다.');
  const patterns = match[1].split('|').map((part) => part.trim()).filter(Boolean);
  if (patterns.length === 0) throw new Error('CI 경로 필터가 비어 있습니다.');
  return patterns.map((pattern) => (pattern.endsWith('/*') ? `${pattern.slice(0, -1)}**` : pattern));
}

function jobCondition(lines) {
  const index = lines.findIndex((line) => /^    if:/.test(line));
  if (index === -1) return null;
  const value = lines[index].slice('    if:'.length);
  if (!/^>-(?:\s+#|$)/.test(value.trim())) return scalar(value);

  const body = [];
  for (let i = index + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) {
      body.push('');
      continue;
    }
    if (!line.startsWith('     ')) break;
    if (!/^ {6}\S/.test(line)) throw new Error('여러 줄로 적은 작업 조건식을 읽지 못했습니다.');
    body.push(line.slice(6).trimEnd());
  }
  return body.join(' ').trimEnd();
}

function workflowName(yaml) {
  for (const line of yaml.split(/\r?\n/)) {
    const match = line.match(/^name:\s*(.*)$/);
    if (!match) continue;
    const name = scalar(match[1]);
    if (!name) throw new Error('워크플로 이름이 없습니다.');
    return name;
  }
  throw new Error('워크플로 이름이 없습니다.');
}

function parseWorkflow(yaml) {
  const lines = yaml.split(/\r?\n/);
  const start = lines.findIndex((line) => line === 'jobs:');
  if (start === -1) throw new Error('jobs 블록이 없습니다.');
  const jobs = [];
  let current = null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '' || line.trim().startsWith('#')) {
      if (current) current.lines.push(line);
      continue;
    }
    const id = line.match(/^  ([A-Za-z0-9_-]+):\s*(?:#.*)?$/);
    if (id) {
      current = { id: id[1], lines: [] };
      jobs.push(current);
      continue;
    }
    if (!line.startsWith(' ')) {
      end = i;
      break;
    }
    if (!current) throw new Error('작업 정의를 읽지 못했습니다.');
    current.lines.push(line);
  }
  if (jobs.length === 0) throw new Error('작업이 없습니다.');
  return {
    header: lines.slice(0, start).join('\n'),
    jobs,
    footer: lines.slice(end).join('\n'),
  };
}

function explicitName(lines) {
  for (const line of lines) {
    const match = line.match(/^    name:\s*(.*)$/);
    if (match) return scalar(match[1]);
  }
  return null;
}

function parseFlowList(text) {
  const trimmed = text.trim();
  if (!trimmed.startsWith('[')) return null;
  let quote = null;
  let close = -1;
  const parts = [];
  let start = 1;
  for (let i = 1; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (quote === "'") {
      if (ch === "'") {
        if (trimmed[i + 1] === "'") i += 1;
        else quote = null;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === ',') {
      parts.push(trimmed.slice(start, i));
      start = i + 1;
    } else if (ch === ']') {
      parts.push(trimmed.slice(start, i));
      close = i;
      break;
    } else if (ch === '#' && (trimmed[i - 1] === ' ' || trimmed[i - 1] === '\t')) {
      return null;
    }
  }
  if (quote || close === -1) return null;
  const suffix = trimmed.slice(close + 1);
  if (suffix && !/^[ \t]+#/.test(suffix)) return null;
  const values = parts.map((part) => scalar(part)).filter((part) => part.length > 0);
  return values.length > 0 ? values : null;
}

function matrixAxes(lines) {
  if (lines.some((line) => /^      matrix:\s*\S/.test(line))) throw new Error('matrix를 한 줄로 적으면 읽지 못합니다.');
  const index = lines.findIndex((line) => line === '      matrix:');
  if (index === -1) return null;
  const axes = [];
  for (let i = index + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '' || line.trim().startsWith('#')) continue;
    if (!line.startsWith('        ')) break;
    const keyMatch = line.match(/^        ([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!keyMatch) throw new Error('matrix 값을 읽지 못했습니다.');
    if (keyMatch[1] === 'include' || keyMatch[1] === 'exclude') throw new Error('matrix include/exclude는 읽지 못합니다.');
    const rest = keyMatch[2].trim();
    let values;
    if (rest) {
      values = parseFlowList(rest);
      if (!values) throw new Error(`matrix ${keyMatch[1]} 값을 읽지 못했습니다.`);
    } else {
      values = [];
      for (let j = i + 1; j < lines.length; j += 1) {
        const item = lines[j].match(/^          - (.+)$/);
        if (!item) break;
        const value = scalar(item[1]);
        if (!value) throw new Error(`matrix ${keyMatch[1]} 값을 읽지 못했습니다.`);
        values.push(value);
        i = j;
      }
    }
    if (values.length === 0) throw new Error(`matrix ${keyMatch[1]} 값이 없습니다.`);
    axes.push(values);
  }
  if (axes.length === 0) throw new Error('matrix 축이 없습니다.');
  return axes;
}

function expandJob(job) {
  const name = explicitName(job.lines);
  if (name && name.includes('${{')) throw new Error(`${job.id} 작업 이름에 식이 있어 읽지 못합니다.`);
  const axes = matrixAxes(job.lines);
  if (name && axes) throw new Error(`${job.id} 작업은 이름과 matrix를 함께 쓰면 읽지 못합니다.`);
  if (!axes) return [name || job.id];
  const combos = axes.reduce((acc, values) => acc.flatMap((prefix) => values.map((value) => prefix.concat(value))), [[]]);
  return combos.map((values) => `${job.id} (${values.join(', ')})`);
}

export function jobCheckNames(yaml) {
  const names = parseWorkflow(yaml).jobs.flatMap(expandJob);
  if (new Set(names).size !== names.length) throw new Error('검사 이름이 중복됩니다.');
  return names;
}

export function workflowContract(ciYaml) {
  const createMissingSecurityError = () => new Error(`base 커밋의 ci.yml에 항상 실행되는 security 검사가 없습니다. ${MANUAL_INSTALL}`);
  if (!ciYaml) throw createMissingSecurityError();
  const ciName = workflowName(ciYaml);
  const ciPaths = codePathPatterns(ciYaml);
  const alwaysChecks = [];
  const ciChecks = [];
  const docsChecks = [];
  const seen = new Set();
  for (const job of parseWorkflow(ciYaml).jobs) {
    const names = expandJob(job);
    for (const name of names) {
      if (seen.has(name)) throw new Error('검사 이름이 중복됩니다.');
      seen.add(name);
    }
    const condition = jobCondition(job.lines);
    const entries = names.map((name) => ({ name, workflow: ciName, workflowPath: CI_WORKFLOW }));
    if (job.id === 'coverage-comment') {
      const expected = [
        '!cancelled() &&',
        "needs.test.outputs.coverage-line != '' &&",
        'github.event.pull_request.head.repo.full_name == github.repository &&',
        "github.event.pull_request.user.login != 'dependabot[bot]' &&",
        "github.actor != 'dependabot[bot]'",
      ].join(' ');
      if (condition !== expected) throw new Error(`${job.id} 작업의 조건식을 읽지 못했습니다: ${condition}`);
      continue;
    }
    if (condition === null || (['changes', 'security'].includes(job.id) && condition === "github.event_name == 'pull_request'")) {
      alwaysChecks.push(...entries);
    } else if (condition === "needs.changes.outputs.code == 'true'" || (job.id === 'chromium-125' && condition === "${{ !cancelled() && (github.event_name != 'pull_request' || needs.changes.outputs.code == 'true') }}")) {
      ciChecks.push(...entries);
    } else if (condition === "needs.changes.outputs.docs == 'true'") {
      docsChecks.push(...entries);
    } else {
      throw new Error(`${job.id} 작업의 조건식을 읽지 못했습니다: ${condition}`);
    }
  }
  if (!alwaysChecks.some((check) => check.name === SECURITY_CHECK)) throw createMissingSecurityError();
  if (ciChecks.length === 0 || docsChecks.length === 0) {
    throw new Error('CI와 docs 필수 검사를 모두 읽지 못했습니다.');
  }
  return {
    ciPaths,
    alwaysChecks,
    ciChecks,
    docsChecks,
  };
}

function changedPaths(files) {
  const paths = [];
  for (const file of files) {
    if (typeof file === 'string') {
      paths.push(file);
      continue;
    }
    if (file?.filename) paths.push(file.filename);
    if (file?.previousFilename) paths.push(file.previousFilename);
  }
  return [...new Set(paths)];
}

export function requiredChecks(files, contract) {
  const paths = changedPaths(files);
  if (paths.length === 0) {
    return { ok: false, code: 'no-files', message: '변경 파일이 없어 필요한 검사를 정할 수 없습니다.', checks: [] };
  }
  for (const file of paths) {
    if (!isClassifiable(file)) {
      return { ok: false, code: 'unclassifiable', message: `변경 파일 ${file}의 경로를 분류할 수 없습니다.`, checks: [] };
    }
  }
  let ci = false;
  let docs = false;
  for (const file of paths) {
    if (matchesFilter(file, contract.ciPaths)) ci = true;
    else docs = true;
  }
  const checks = [];
  if (Array.isArray(contract.alwaysChecks)) checks.push(...contract.alwaysChecks);
  if (ci) checks.push(...contract.ciChecks);
  if (docs) checks.push(...contract.docsChecks);
  if (checks.length === 0) {
    return { ok: false, code: 'no-required', message: '필요한 검사가 없어 머지하지 않습니다.', checks: [] };
  }
  return { ok: true, checks, ci, docs };
}

function timeOf(value) {
  const parsed = Date.parse(value || '');
  return Number.isFinite(parsed) ? parsed : 0;
}

function compareExecution(left, right) {
  const leftCreatedAt = timeOf(left.runCreatedAt);
  const rightCreatedAt = timeOf(right.runCreatedAt);
  if (leftCreatedAt !== rightCreatedAt) return leftCreatedAt > rightCreatedAt ? 1 : -1;
  const leftRunId = left.runId || 0;
  const rightRunId = right.runId || 0;
  if (leftRunId !== rightRunId) return leftRunId > rightRunId ? 1 : -1;
  const leftAttempt = left.runAttempt || 0;
  const rightAttempt = right.runAttempt || 0;
  if (leftAttempt !== rightAttempt) return leftAttempt > rightAttempt ? 1 : -1;
  return 0;
}

function latestExecutionJobs(jobs) {
  let best = null;
  for (const job of jobs) {
    if (!best || compareExecution(job, best) > 0) best = job;
  }
  if (!best) return [];
  return jobs.filter((job) => compareExecution(job, best) === 0);
}

function blockersFor(check, jobs) {
  if (jobs.length === 0) {
    return [{ code: 'missing', check: check.name, message: `${check.name} 검사가 이 HEAD에 없습니다.` }];
  }
  const pending = jobs.find((job) => job.status !== 'completed');
  if (pending) {
    return [{
      code: 'pending',
      check: check.name,
      message: `${check.name} 검사가 아직 끝나지 않았습니다 (${pending.status || 'unknown'}). 끝난 뒤에 다시 실행하세요.`,
    }];
  }
  const blockers = [];
  for (const job of jobs) {
    if (job.conclusion === 'cancelled' || job.conclusion === 'canceled') {
      blockers.push({ code: 'cancelled', check: check.name, message: `${check.name} 검사가 취소되었습니다.` });
      continue;
    }
    if (!Number.isInteger(job.steps) || job.steps < 0) {
      blockers.push({ code: 'unverified-steps', check: check.name, message: `${check.name} 검사의 단계 수를 확인하지 못했습니다. 성공으로 보지 않습니다.` });
      continue;
    }
    if (job.steps === 0) {
      const extra = job.billingNote ? ` ${job.billingNote}` : '';
      blockers.push({
        code: 'zero-step',
        check: check.name,
        message: `${check.name} 검사가 시작해서 성공한 단계 없이 끝났습니다 (${job.conclusion || 'unknown'}).${extra}`,
      });
      continue;
    }
    if (job.conclusion !== 'success') {
      blockers.push({ code: 'failed', check: check.name, message: `${check.name} 검사가 성공이 아닙니다 (${job.conclusion || 'unknown'}).` });
    }
  }
  return blockers;
}

function workflowFilePath(run) {
  const value = run && typeof run.path === 'string' ? run.path : '';
  return isClassifiable(value) ? value : '';
}

function trustedWorkflowPath(check) {
  if (check && typeof check.workflowPath === 'string' && isClassifiable(check.workflowPath)) {
    return check.workflowPath;
  }
  if (check && check.workflow === 'CI') return CI_WORKFLOW;
  return '';
}

export function evaluateMergeGate({ headSha, currentHeadSha, required, jobs, checkRunCount }) {
  const blockers = [];
  if (currentHeadSha && currentHeadSha !== headSha) {
    blockers.push({
      code: 'head-changed',
      message: `HEAD가 ${headSha}에서 ${currentHeadSha}로 바뀌었습니다. 새 HEAD로 다시 확인하세요.`,
    });
  }
  const matching = (jobs || []).filter((job) => job.headSha === headSha);
  if (matching.length === 0) {
    blockers.push(checkRunCount === 0
      ? { code: 'no-checks', message: '이 HEAD에 보고된 검사가 없습니다. 검사가 없으므로 머지하지 않습니다.' }
      : { code: 'unverified-steps', message: '검사 기록은 있으나 작업 단계를 확인하지 못했습니다. 성공으로 보지 않습니다.' });
    return { ok: false, blockers };
  }
  const byWorkflow = new Map();
  for (const job of matching) {
    if (typeof job.workflowPath !== 'string' || !isClassifiable(job.workflowPath)) continue;
    if (!byWorkflow.has(job.workflowPath)) byWorkflow.set(job.workflowPath, []);
    byWorkflow.get(job.workflowPath).push(job);
  }
  for (const check of required) {
    const workflowPath = trustedWorkflowPath(check);
    const runJobs = latestExecutionJobs(byWorkflow.get(workflowPath) || []);
    const named = runJobs.filter((job) => job.name === check.name && job.workflowPath === workflowPath);
    blockers.push(...blockersFor(check, named));
  }
  return { ok: blockers.length === 0, blockers };
}

export function normalizeJob(job, run = null) {
  if (!job || typeof job.name !== 'string' || typeof job.head_sha !== 'string') {
    throw new Error('작업 응답에 이름 또는 HEAD가 없습니다.');
  }
  const runId = run && Number.isSafeInteger(run.id) ? run.id : (Number.isSafeInteger(job.run_id) ? job.run_id : 0);
  const jobAttempt = Number(job.run_attempt);
  const runAttemptValue = Number(run && run.run_attempt);
  const runAttempt = Number.isSafeInteger(jobAttempt) && jobAttempt > 0
    ? jobAttempt
    : (Number.isSafeInteger(runAttemptValue) && runAttemptValue > 0 ? runAttemptValue : 0);
  const createdAt = run && typeof run.created_at === 'string' ? run.created_at : '';
  const jobCreatedAt = typeof job.run_created_at === 'string' ? job.run_created_at : '';
  return {
    id: job.id,
    name: job.name,
    workflow: job.workflow_name,
    workflowPath: workflowFilePath(run),
    headSha: job.head_sha,
    status: String(job.status || '').toLowerCase(),
    conclusion: job.conclusion == null ? null : String(job.conclusion).toLowerCase(),
    steps: Array.isArray(job.steps)
      ? job.steps.filter((step) => step?.conclusion === 'success' && typeof step.started_at === 'string' && Number.isFinite(Date.parse(step.started_at))).length
      : null,
    runId,
    runAttempt,
    runCreatedAt: createdAt || jobCreatedAt,
    startedAt: job.started_at || '',
    completedAt: job.completed_at || '',
  };
}

function ghJson(gh, args) {
  const stdout = gh(args);
  if (!stdout || !stdout.trim()) throw new Error('gh 응답이 비어 있습니다.');
  try {
    return JSON.parse(stdout);
  } catch {
    throw new Error('gh 응답을 JSON으로 읽지 못했습니다.');
  }
}

function listPaged(fetchPage) {
  const items = [];
  let total = null;
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const { batch, totalCount } = fetchPage(page);
    if (!Array.isArray(batch)) throw new Error('목록 응답이 배열이 아닙니다.');
    if (totalCount != null) total = totalCount;
    items.push(...batch);
    if (batch.length < PAGE_SIZE) break;
    if (page === MAX_PAGES) throw new Error('목록이 잘려 필요한 검사를 모두 확인하지 못했습니다.');
  }
  if (total != null && total > items.length) throw new Error('목록이 잘려 필요한 검사를 모두 확인하지 못했습니다.');
  if (items.length >= MAX_PAGES * PAGE_SIZE) throw new Error('목록이 잘려 필요한 검사를 모두 확인하지 못했습니다.');
  return items;
}

function readTree(repo, gh, ref) {
  const commit = ghJson(gh, ['api', `repos/${repo}/git/commits/${assertSha(ref)}`]);
  const treeSha = assertSha(commit?.tree?.sha, 'tree SHA');
  const body = ghJson(gh, ['api', `repos/${repo}/git/trees/${treeSha}?recursive=1`]);
  if (body?.sha !== treeSha || body.truncated !== false || !Array.isArray(body.tree)) {
    throw new Error('커밋의 전체 파일 트리를 확인하지 못했습니다.');
  }
  const files = new Map();
  for (const entry of body.tree) {
    if (!isClassifiable(entry?.path) || files.has(entry.path) || !SHA.test(entry.sha || '')
      || !['040000', '100644', '100755', '120000', '160000'].includes(entry.mode)) {
      throw new Error('커밋 파일 트리의 항목을 확인하지 못했습니다.');
    }
    files.set(entry.path, entry);
  }
  return files;
}

function isRegularFile(entry) {
  return !entry || entry.mode === '100644' || entry.mode === '100755';
}

function changedTreeFiles(base, head) {
  const changes = [];
  for (const filename of new Set([...base.keys(), ...head.keys()])) {
    const before = base.get(filename);
    const after = head.get(filename);
    if ((!before || before.mode === '040000') && (!after || after.mode === '040000')) continue;
    if (before?.sha === after?.sha && before?.mode === after?.mode) continue;
    const regular = [before, after].every(isRegularFile);
    changes.push({
      filename,
      markdown: /\.md$/i.test(filename) && [before, after].every((entry) => !entry || entry.mode === '100644'),
      product: PRODUCT_PATH.test(filename) && regular && !TRUST_BASENAME.test(path.posix.basename(filename)),
    });
  }
  return changes;
}

export function createGhClient(repo, gh = defaultGh) {
  assertRepo(repo);
  return {
    pull(number) {
      const body = ghJson(gh, ['api', `repos/${repo}/pulls/${number}`]);
      return {
        number,
        headSha: body.head && body.head.sha,
        baseSha: body.base && body.base.sha,
        baseRef: body.base && body.base.ref,
        draft: Boolean(body.draft),
        merged: Boolean(body.merged),
        state: body.state,
        mergeable: body.mergeable,
      };
    },
    files(number) {
      return listPaged((page) => ({
        batch: ghJson(gh, ['api', `repos/${repo}/pulls/${number}/files?per_page=${PAGE_SIZE}&page=${page}`]),
      })).map((file) => ({
        filename: file.filename,
        previousFilename: file.previous_filename || null,
        status: file.status,
      }));
    },
    gateChanges(baseSha, headSha) {
      return changedTreeFiles(readTree(repo, gh, baseSha), readTree(repo, gh, headSha));
    },
    file(filePath, ref) {
      const encoded = filePath.split('/').map(encodeURIComponent).join('/');
      return gh(['api', '-H', 'Accept: application/vnd.github.raw', `repos/${repo}/contents/${encoded}?ref=${encodeURIComponent(ref)}`]);
    },
    jobs(sha, required) {
      assertSha(sha);
      const runs = listPaged((page) => {
        const body = ghJson(gh, ['api', `repos/${repo}/actions/runs?head_sha=${sha}&per_page=${PAGE_SIZE}&page=${page}`]);
        if (!body || !Array.isArray(body.workflow_runs)) throw new Error('워크플로 실행 응답을 읽지 못했습니다.');
        return { batch: body.workflow_runs, totalCount: body.total_count };
      });
      const jobs = [];
      const requiredPaths = required && new Set(required.map(trustedWorkflowPath));
      const latestByWorkflow = new Map();
      for (const run of runs) {
        if (run.head_sha !== sha) continue;
        if (!Number.isSafeInteger(run.id)) throw new Error('워크플로 실행 번호가 올바르지 않습니다.');
        if (typeof run.created_at !== 'string' || !Number.isFinite(Date.parse(run.created_at))) {
          throw new Error('워크플로 실행 시각을 읽지 못했습니다.');
        }
        if (!Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1) {
          throw new Error('워크플로 실행 횟수를 읽지 못했습니다.');
        }
        const workflowPath = workflowFilePath(run);
        if (!workflowPath) throw new Error('워크플로 파일 경로를 읽지 못했습니다.');
        const runJobs = listPaged((page) => {
          const body = ghJson(gh, ['api', `repos/${repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=${PAGE_SIZE}&page=${page}`]);
          if (!body || !Array.isArray(body.jobs)) throw new Error('작업 목록을 읽지 못했습니다.');
          return { batch: body.jobs, totalCount: body.total_count };
        });
        const execution = {
          runId: run.id,
          runAttempt: run.run_attempt,
          runCreatedAt: run.created_at,
          hasJobs: false,
        };
        for (const job of runJobs) {
          const normalized = normalizeJob(job, run);
          if (normalized.headSha === sha && compareExecution(normalized, execution) === 0) {
            execution.hasJobs = true;
          }
          jobs.push(normalized);
        }
        if (!requiredPaths || requiredPaths.has(workflowPath)) {
          const latest = latestByWorkflow.get(workflowPath);
          if (!latest || compareExecution(execution, latest) > 0) latestByWorkflow.set(workflowPath, execution);
        }
      }
      for (const [workflowPath, latest] of latestByWorkflow) {
        if (!latest.hasJobs) {
          throw new Error(`${workflowPath}의 최신 실행(${latest.runId}, ${latest.runAttempt}번째 시도)에 이 HEAD의 작업이 없습니다.`);
        }
      }
      return jobs;
    },
    checkRunCount(sha) {
      assertSha(sha);
      const body = ghJson(gh, ['api', `repos/${repo}/commits/${sha}/check-runs?per_page=1`]);
      if (!body || typeof body.total_count !== 'number') throw new Error('검사 개수를 읽지 못했습니다.');
      return body.total_count;
    },
    annotations(id) {
      if (!Number.isSafeInteger(id)) return [];
      const stdout = gh(['api', `repos/${repo}/check-runs/${id}/annotations`]);
      if (!stdout || !stdout.trim()) return [];
      const body = JSON.parse(stdout);
      return Array.isArray(body) ? body : [];
    },
    merge(number, sha) {
      return gh(mergeCommand(repo, number, sha));
    },
    mergeOutcome(number) {
      const [owner, name] = repo.split('/');
      const body = ghJson(gh, [
        'api', 'graphql',
        '-f', 'query=query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { state headRefOid mergeQueueEntry { id } } } }',
        '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`,
      ]);
      const pull = body?.data?.repository?.pullRequest;
      if (body?.errors?.length || !['OPEN', 'CLOSED', 'MERGED'].includes(pull?.state)) {
        throw new Error('GitHub 응답에서 PR 상태를 확인할 수 없습니다.');
      }
      return pull;
    },
  };
}

function detectRepo(gh) {
  const body = ghJson(gh, ['repo', 'view', '--json', 'nameWithOwner']);
  if (!body || typeof body.nameWithOwner !== 'string') throw new Error('저장소를 확인하지 못했습니다. --repo owner/name 을 지정하세요.');
  return assertRepo(body.nameWithOwner);
}

function defaultGh(args) {
  const result = spawnSync('gh', args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60000,
    maxBuffer: 10 * 1024 * 1024,
    env: { ...process.env, GH_PROMPT_DISABLED: '1' },
  });
  if (result.error) {
    if (result.error.code === 'ETIMEDOUT') throw new Error('gh 응답이 시간 안에 끝나지 않았습니다.');
    if (result.error.code === 'ENOENT') throw new Error('gh를 찾지 못했습니다.');
    throw new Error(result.error.message);
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim();
    throw new Error(detail || `gh가 ${result.status}로 끝났습니다.`);
  }
  return result.stdout || '';
}

function stateBlockers(pull) {
  const blockers = [];
  if (pull.merged) blockers.push({ code: 'merged', message: '이미 머지된 PR입니다.' });
  else if (pull.state !== 'open') blockers.push({ code: 'closed', message: '닫힌 PR은 머지하지 않습니다.' });
  if (pull.draft) blockers.push({ code: 'draft', message: '초안 PR은 머지하지 않습니다.' });
  if (pull.baseRef !== 'main') blockers.push({ code: 'base', message: 'base가 main이 아니므로 머지하지 않습니다.' });
  if (pull.mergeable === false) blockers.push({ code: 'conflict', message: '충돌이 있어 머지하지 않습니다.' });
  return blockers;
}

function notesFor(client, job) {
  try {
    const notes = client.annotations(job.id);
    const text = Array.isArray(notes) ? notes.map((note) => note && note.message).filter(Boolean).join(' ') : '';
    if (/payments have failed|spending limit/i.test(text)) return BILLING_NOTE;
  } catch {
    return '';
  }
  return '';
}

function fail(io, number, headSha, blockers, heading = '머지하지 않습니다.') {
  const head = headSha ? ` HEAD ${headSha}` : '';
  io.error(`${heading}${head}`);
  for (const blocker of blockers) io.error(`- ${blocker.message}`);
  return { ok: false, blockers, merged: false, dryRun: false, number, headSha, checks: [], exitCode: 1 };
}

function pass(io, number, headSha, checks, dryRun) {
  const names = checks.map((check) => check.name).join(', ');
  io.log(`PR #${number} HEAD ${headSha} 검사를 통과했습니다: ${names}.`);
  if (dryRun) io.log('확인만 했습니다. 머지하지 않습니다.');
  else io.log(`PR #${number}의 머지가 완료됐습니다.`);
  return { ok: true, blockers: [], merged: !dryRun, dryRun, number, headSha, checks, exitCode: 0 };
}

function normalizeSource(text) {
  return String(text).replace(/\r\n/g, '\n');
}

function runningScriptSource() {
  return fs.readFileSync(import.meta.filename, 'utf8');
}

function isMissingFile(error) {
  const message = error && error.message ? error.message : '';
  return /HTTP 404|Not Found/i.test(message);
}

function readOptionalFile(client, filePath, ref) {
  try {
    return client.file(filePath, ref);
  } catch (error) {
    if (isMissingFile(error)) return null;
    throw error;
  }
}

function sameScript(left, right) {
  if (left == null || right == null) return left == null && right == null;
  return normalizeSource(left) === normalizeSource(right);
}

function reviewHint(number, baseSha, headSha) {
  return `PR #${number}의 차이를 검토한 뒤 작업 트리 밖에 내려받은 main 검사기에 --bootstrap ${baseSha}:${headSha} 를 전달하세요.`;
}

function changedCiScripts(gate) {
  return CI_PACKAGE_SCRIPTS.filter((name) => gate.base.scripts?.[name] !== gate.head.scripts?.[name]);
}

function gateInputChanges(client, baseSha, headSha) {
  const inputs = [];
  for (const { filename, markdown, product } of client.gateChanges(baseSha, headSha)) {
    if (product) continue;
    const executionPath = /^(?:\.github|bridge|extension|scripts|test|node_modules)(?:\/|$)/i.test(filename);
    if (markdown && !executionPath) continue;
    inputs.push(filename);
  }
  return inputs;
}

function changedCiCheckNames(baseCi, headCi) {
  if (baseCi === headCi) return new Set();
  if (baseCi == null || headCi == null) return null;
  try {
    const base = parseWorkflow(baseCi);
    const head = parseWorkflow(headCi);
    if (base.header !== head.header || base.footer !== head.footer) return null;
    const baseById = new Map(base.jobs.map((job) => [job.id, job]));
    const headById = new Map(head.jobs.map((job) => [job.id, job]));
    if (baseById.size !== headById.size) return null;
    for (const id of baseById.keys()) {
      if (!headById.has(id)) return null;
    }
    const changed = new Set();
    for (const [id, baseJob] of baseById) {
      const headJob = headById.get(id);
      if (baseJob.lines.join('\n') === headJob.lines.join('\n')) continue;
      if (id === 'changes') return null;
      for (const name of expandJob(baseJob)) changed.add(name);
      for (const name of expandJob(headJob)) changed.add(name);
    }
    return changed;
  } catch {
    return null;
  }
}

function workflowChanged(check, gate, inputs, ciScriptsChanged, changedCiNames) {
  if (check.workflowPath !== CI_WORKFLOW) return false;
  if (ciScriptsChanged || inputs.some((filename) => filename !== CI_WORKFLOW)) return true;
  if (gate.base.ci === gate.head.ci) return false;
  if (!changedCiNames) return true;
  return changedCiNames.has(check.name);
}

function gateIntegrityDiff(gate, inputs, ciScripts, number, baseSha, headSha) {
  const diffs = [];
  if (gate.base.ci !== gate.head.ci) {
    diffs.push({
      code: 'workflow-changed',
      message: `ci.yml이 base와 다릅니다. 바뀐 워크플로로 필수 검사를 정할 수 없으므로 머지하지 않습니다. ${reviewHint(number, baseSha, headSha)}`,
    });
  }
  if (ciScripts.length > 0) {
    diffs.push({
      code: 'ci-scripts-changed',
      message: `CI에서 실행하는 package.json 스크립트가 base와 다릅니다: ${ciScripts.join(', ')}. 해당 CI 결과는 인정하지 않습니다. ${reviewHint(number, baseSha, headSha)}`,
    });
  }
  if (inputs.length > 0) {
    const paths = inputs.slice(0, 5);
    const remaining = inputs.length - paths.length;
    const listed = paths.map((filename) => JSON.stringify(filename)).join(', ');
    diffs.push({
      code: 'ci-inputs-changed',
      message: `CI 신뢰 입력이 base와 다릅니다: ${listed}${remaining > 0 ? ` 외 ${remaining}개` : ''}. 해당 검사 결과는 인정하지 않습니다. ${reviewHint(number, baseSha, headSha)}`,
    });
  }
  if (!sameScript(gate.base.script, gate.head.script)) {
    diffs.push({
      code: 'checker-changed',
      message: `HEAD의 scripts/merge-pr.js가 base와 다릅니다. HEAD 검사기는 실행하지 않습니다. ${reviewHint(number, baseSha, headSha)}`,
    });
  }
  if (mergeEntry(gate.base.scripts) !== mergeEntry(gate.head.scripts)) {
    diffs.push({
      code: 'entry-changed',
      message: `package.json의 merge 진입점이 base와 다릅니다. 바뀐 진입점으로 머지하지 않습니다. ${reviewHint(number, baseSha, headSha)}`,
    });
  }
  return diffs;
}

function loadGateFiles(client, baseSha, headSha, baseScript) {
  return {
    base: {
      ci: readOptionalFile(client, CI_WORKFLOW, baseSha),
      script: baseScript,
      scripts: packageScripts(client.file(PACKAGE_JSON, baseSha)),
    },
    head: {
      ci: readOptionalFile(client, CI_WORKFLOW, headSha),
      script: readOptionalFile(client, MERGE_SCRIPT, headSha),
      scripts: packageScripts(readOptionalFile(client, PACKAGE_JSON, headSha)),
    },
  };
}

function loadGateDecision(client, options, headSha, baseSha) {
  const bootstrap = options.bootstrap;
  const tokenMatches = Boolean(bootstrap) && bootstrap.baseSha === baseSha && bootstrap.headSha === headSha;
  if (bootstrap && !tokenMatches) {
    return {
      blockers: [{
        code: 'bootstrap-mismatch',
        message: `bootstrap 확인 값이 이 PR의 base ${baseSha}와 HEAD ${headSha}가 아닙니다.`,
      }],
      checks: [],
      waived: [],
    };
  }
  const baseScript = readOptionalFile(client, MERGE_SCRIPT, baseSha);
  if (typeof baseScript !== 'string' || !baseScript.trim()) {
    return {
      blockers: [{ code: 'checker-missing', message: `base 커밋에 검사기가 없습니다. ${MANUAL_INSTALL}` }],
      checks: [],
      waived: [],
    };
  }
  const gate = loadGateFiles(client, baseSha, headSha, baseScript);
  const contract = workflowContract(gate.base.ci);
  const ciScripts = changedCiScripts(gate);
  const inputs = gateInputChanges(client, baseSha, headSha);
  const diffs = gateIntegrityDiff(gate, inputs, ciScripts, options.number, baseSha, headSha);
  if (tokenMatches && diffs.length === 0) {
    return {
      blockers: [{
        code: 'bootstrap-unneeded',
        message: '검사기와 검사 입력이 base와 같습니다. --bootstrap 없이 다시 실행하세요.',
      }],
      checks: [],
      waived: [],
    };
  }
  if (!tokenMatches && diffs.length > 0) return { blockers: diffs, checks: [], waived: [] };
  const required = requiredChecks(client.files(options.number), contract);
  if (!required.ok) return { blockers: [{ code: required.code, message: required.message }], checks: [], waived: [] };
  const waive = tokenMatches && diffs.length > 0;
  const changedCiNames = waive ? changedCiCheckNames(gate.base.ci, gate.head.ci) : null;
  const changed = (check) => workflowChanged(check, gate, inputs, ciScripts.length > 0, changedCiNames);
  const waived = waive ? required.checks.filter(changed) : [];
  const checks = waive ? required.checks.filter((check) => !changed(check)) : required.checks;
  if (checks.length === 0) {
    return {
      blockers: [{
        code: 'no-unchanged-checks',
        message: '신뢰할 수 있는 필수 검사가 남지 않았습니다. 저장소 관리자가 변경 사항과 검사 결과를 직접 확인하세요.',
      }],
      checks: [],
      waived,
    };
  }
  if (waived.some((check) => check.name === SECURITY_CHECK)) {
    return {
      blockers: [{
        code: 'security-check-changed',
        message: `security 검사의 신뢰 입력이 바뀌었습니다. ${MANUAL_INSTALL}`,
      }],
      checks: [],
      waived,
    };
  }
  const jobs = client.jobs(headSha, checks).map((job) => ({
    ...job,
    billingNote: job.steps === 0 ? notesFor(client, job) : '',
  }));
  return {
    blockers: evaluateMergeGate({
      headSha,
      currentHeadSha: headSha,
      required: checks,
      jobs,
      checkRunCount: client.checkRunCount(headSha),
    }).blockers,
    checks,
    waived,
  };
}

function mergeAfterRecheck(client, options, io, headSha, baseSha) {
  let again;
  try {
    again = client.pull(options.number);
    assertSha(again.headSha);
  } catch (error) {
    return fail(io, options.number, headSha, [{ code: 'fetch-failed', message: `머지 직전에 HEAD를 다시 읽지 못했습니다. ${error.message}` }]);
  }
  if (again.headSha !== headSha) {
    return fail(io, options.number, headSha, [{
      code: 'head-changed',
      message: `HEAD가 ${headSha}에서 ${again.headSha}로 바뀌었습니다. 새 HEAD로 다시 확인하세요.`,
    }]);
  }
  let againBaseSha;
  try {
    againBaseSha = assertSha(again.baseSha, 'base SHA');
  } catch (error) {
    return fail(io, options.number, headSha, [{ code: 'fetch-failed', message: `머지 직전에 base를 다시 읽지 못했습니다. ${error.message}` }]);
  }
  if (againBaseSha !== baseSha) {
    return fail(io, options.number, headSha, [{
      code: 'base-changed',
      message: `base 커밋이 ${baseSha}에서 ${againBaseSha}로 바뀌었습니다. 새 base 커밋으로 다시 확인하세요.`,
    }]);
  }
  const againBlockers = stateBlockers(again);
  if (againBlockers.length > 0) return fail(io, options.number, headSha, againBlockers);
  let finalDecision;
  try {
    finalDecision = loadGateDecision(client, options, headSha, baseSha);
  } catch (error) {
    return fail(io, options.number, headSha, [{
      code: 'fetch-failed',
      message: `머지 직전에 필요한 검사를 다시 확인하지 못했습니다. ${error.message}`,
    }]);
  }
  if (finalDecision.blockers.length > 0) return fail(io, options.number, headSha, finalDecision.blockers);
  try {
    client.merge(options.number, headSha);
  } catch (error) {
    return fail(io, options.number, headSha, [{ code: 'merge-failed', message: `머지 명령이 실패했습니다. ${error.message}` }]);
  }
  let outcome;
  try {
    outcome = client.mergeOutcome(options.number);
  } catch (error) {
    return fail(io, options.number, headSha, [{
      code: 'merge-status-unverified',
      message: `GitHub에서 PR 상태를 다시 확인하세요. ${error.message}`,
    }], '머지 결과를 확인하지 못했습니다.');
  }
  if (outcome.headRefOid === headSha) {
    if (outcome.state === 'MERGED') return pass(io, options.number, headSha, finalDecision.checks, false);
    if (outcome.state === 'OPEN' && outcome.mergeQueueEntry?.id) {
      return fail(io, options.number, headSha, [{
        code: 'merge-queued',
        message: `PR #${options.number}가 merge queue에 있습니다. GitHub에서 머지가 끝났는지 확인하세요.`,
      }], '아직 머지되지 않았습니다.');
    }
  }
  return fail(io, options.number, headSha, [{
    code: 'merge-unconfirmed',
    message: `검사한 HEAD가 머지됐는지 GitHub에서 PR #${options.number}의 상태를 확인하세요.`,
  }], '머지 완료를 확인하지 못했습니다.');
}

function runMergeInner(argv, deps, io) {
  const options = parseArgs(argv);
  const client = deps.client || createGhClient(options.repo || detectRepo(deps.gh || defaultGh), deps.gh || defaultGh);
  const pull = client.pull(options.number);
  const headSha = assertSha(pull.headSha);
  let baseSha;
  try {
    baseSha = assertSha(pull.baseSha, 'base SHA');
  } catch (error) {
    return fail(io, options.number, headSha, [{
      code: 'fetch-failed',
      message: `검사를 확인하지 못했습니다. ${error.message}`,
    }]);
  }
  try {
    const mainSource = readOptionalFile(client, MERGE_SCRIPT, MAIN_REF);
    if (typeof mainSource !== 'string' || !mainSource.trim()) {
      return fail(io, options.number, headSha, [{
        code: 'checker-missing',
        message: `main에서 검사기를 읽지 못했습니다. ${MANUAL_INSTALL}`,
      }]);
    }
    if (!sameScript(mainSource, runningScriptSource())) {
      return fail(io, options.number, headSha, [{
        code: 'checker-untrusted',
        message: '실행 중인 검사기가 main과 다릅니다. README대로 작업 트리 밖에 main 검사기를 다시 내려받으세요.',
      }]);
    }
  } catch (error) {
    return fail(io, options.number, headSha, [{
      code: 'fetch-failed',
      message: `main 검사기를 확인하지 못했습니다. ${error.message}`,
    }]);
  }
  const blockers = stateBlockers(pull);
  let checks = [];
  let waived = [];
  if (blockers.length === 0) {
    try {
      const loaded = loadGateDecision(client, options, headSha, baseSha);
      blockers.push(...loaded.blockers);
      checks = loaded.checks;
      waived = loaded.waived;
    } catch (error) {
      blockers.push({ code: 'fetch-failed', message: `검사를 확인하지 못했습니다. ${error.message}` });
    }
  }
  if (blockers.length > 0) return fail(io, options.number, headSha, blockers);
  if (waived.length > 0) {
    io.log(`워크플로 또는 신뢰 입력이 바뀐 검사는 결과로 보지 않습니다: ${waived.map((check) => check.name).join(', ')}.`);
  }
  if (options.dryRun) return pass(io, options.number, headSha, checks, true);
  return mergeAfterRecheck(client, options, io, headSha, baseSha);
}

export function runMerge(argv, deps = {}) {
  const io = deps.io || { log: console.log, error: console.error };
  try {
    return runMergeInner(argv, deps, io);
  } catch (error) {
    const message = error && error.message ? error.message : '머지 확인에 실패했습니다.';
    io.error(message);
    if (error && error.usage) io.error('사용법: node merge-pr.mjs <PR번호> [--dry-run] [--repo owner/name] [--bootstrap baseSHA:headSHA]');
    return { ok: false, blockers: [{ code: error && error.usage ? 'usage' : 'error', message }], merged: false, exitCode: 1 };
  }
}

// Keep this check local so the downloaded checker can run as a single file.
function isMainModule(metaUrl) {
  if (!process.argv[1]) return false;
  const normalize = (filePath) => {
    let resolved;
    try { resolved = fs.realpathSync(filePath); } catch { resolved = path.resolve(filePath); }
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return normalize(process.argv[1]) === normalize(fileURLToPath(metaUrl));
}

if (isMainModule(import.meta.url)) {
  const result = runMerge(process.argv.slice(2));
  if (!result.ok) process.exitCode = result.exitCode || 1;
}
