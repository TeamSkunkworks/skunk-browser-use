import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGhClient, parseArgs, spawnTrustedChecker } from './merge-pr.js';

export function bootstrapMerge(argv, deps = {}) {
  const options = parseArgs(argv);
  if (!options.bootstrap) throw new Error('--bootstrap 확인 값이 필요합니다.');
  if (!options.repo) throw new Error('bootstrap에는 --repo owner/name 또는 PR URL이 필요합니다.');
  const client = deps.client || createGhClient(options.repo, deps.gh);
  const pull = client.pull(options.number);
  if (pull.baseSha !== options.bootstrap.baseSha || pull.headSha !== options.bootstrap.headSha) {
    throw new Error('--bootstrap의 base/head SHA가 선택한 PR과 일치하지 않습니다.');
  }
  const source = client.file('scripts/merge-pr.js', options.bootstrap.headSha);
  if (typeof source !== 'string' || source.trim().length === 0) {
    throw new Error('PR HEAD의 검사기를 읽지 못했습니다.');
  }
  const checkerArgs = [String(options.number), '--repo', options.repo];
  if (options.dryRun) checkerArgs.push('--dry-run');
  checkerArgs.push('--bootstrap', `${options.bootstrap.baseSha}:${options.bootstrap.headSha}`);
  const execute = deps.spawnTrusted || ((code, args) => spawnTrustedChecker(code, args, {
    spawn: deps.spawn,
    stdio: deps.stdio,
  }));
  return execute(source, checkerArgs);
}

function isMain() {
  const entry = process.argv[1];
  return Boolean(entry) && path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
}

if (isMain()) {
  try {
    const result = bootstrapMerge(process.argv.slice(2));
    if (!result.ok) process.exitCode = result.exitCode || 1;
  } catch (error) {
    console.error(error && error.message ? error.message : 'bootstrap 검사를 시작하지 못했습니다.');
    process.exitCode = 1;
  }
}
