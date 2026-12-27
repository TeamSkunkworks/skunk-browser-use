import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { diagnoseAgentCli, findAgentCli } from '../bridge/backends/agent-process.js';

test('PATH entries are trimmed before resolving quoted directories', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cli-path-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cli = path.join(dir, process.platform === 'win32' ? 'codex.exe' : 'codex');
  fs.writeFileSync(cli, '');
  fs.chmodSync(cli, 0o755);
  assert.equal(findAgentCli('codex', { PATH: `  "${dir}"  ` })?.path, cli);
});

test('Windows wrappers must exist as files even when their entry exists', { skip: process.platform !== 'win32' }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cli-wrapper-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const entry = path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(entry, '');
  const wrapper = path.join(dir, 'codex.cmd');
  assert.equal(diagnoseAgentCli('codex', { CODEX_PATH: wrapper }).pathError, 'notFound');
  assert.equal(findAgentCli('codex', { PATH: dir }), null);
  fs.mkdirSync(wrapper);
  assert.equal(diagnoseAgentCli('codex', { CODEX_PATH: wrapper }).pathError, 'notExecutable');
  fs.rmSync(wrapper, { recursive: true });
  fs.writeFileSync(wrapper, '');
  assert.equal(diagnoseAgentCli('codex', { CODEX_PATH: wrapper }).cli?.path, wrapper);
  assert.equal(findAgentCli('codex', { PATH: dir })?.path, wrapper);
});
