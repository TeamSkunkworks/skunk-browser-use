import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  assertChromiumVersion,
  minimumChromiumMajor,
  parseChromiumMajor,
  resolveChromium125Executable,
} from '../scripts/check-chromium-125.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'check-chromium-125.js');
const INTEGRATION = path.join(ROOT, 'test', 'test-chromium-integration.js');

function runNode(args, env) {
  const clean = { ...process.env };
  delete clean.NODE_TEST_CONTEXT;
  delete clean.CHROMIUM_125_EXECUTABLE;
  delete clean.CHROMIUM_125_REQUIRED;
  const result = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 10000, env: { ...clean, ...env } });
  if (result.error) throw result.error;
  return result;
}

test('Chromium 버전 문자열에서 주버전을 읽고 하한과 어긋난 버전을 거부한다', () => {
  assert.equal(parseChromiumMajor('Chromium 125.0.6422.26'), 125);
  assert.equal(parseChromiumMajor('125.0.6422.61'), 125);
  assert.equal(parseChromiumMajor('Google Chrome 158.0.0.0'), 158);
  assert.equal(parseChromiumMajor('버전 없음'), null);
  assert.equal(minimumChromiumMajor(), 125);
  assert.equal(assertChromiumVersion('Chromium 125.0.6422.26', 125), 125);
  assert.equal(assertChromiumVersion('Chrome/125.0.6422.26', 125), 125);
  assert.throws(() => assertChromiumVersion('Chrome/124.0.0.0', 125), /Chromium 125.*버전 124/);
  assert.throws(() => assertChromiumVersion('Chromium 158.0.0.0', 125), /Chromium 125.*버전 158/);
  assert.throws(() => assertChromiumVersion('', 125), /버전을 읽지 못했습니다/);
});

test('하한 실행이면 실행 파일이 없을 때 최신 Chromium으로 폴백하지 않는다', () => {
  assert.equal(resolveChromium125Executable({}), undefined);
  assert.equal(resolveChromium125Executable({ CHROMIUM_125_EXECUTABLE: '  /opt/chrome125  ' }), '/opt/chrome125');
  assert.throws(
    () => resolveChromium125Executable({ CHROMIUM_125_REQUIRED: '1' }),
    /CHROMIUM_125_EXECUTABLE.*폴백하지 않습니다/,
  );
  assert.throws(
    () => resolveChromium125Executable({ CHROMIUM_125_REQUIRED: 'true', CHROMIUM_125_EXECUTABLE: '   ' }),
    /폴백하지 않습니다/,
  );
});

test('검사 스크립트는 하한 실행에서 실행 파일 누락과 버전 불일치를 실패로 끝낸다', () => {
  const missing = runNode([SCRIPT], { CHROMIUM_125_REQUIRED: '1' });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /CHROMIUM_125_EXECUTABLE/);

  const skipped = runNode([SCRIPT], {});
  assert.equal(skipped.status, 0);
  assert.match(skipped.stdout, /건너뜁니다/);

  const wrongBinary = runNode([SCRIPT], { CHROMIUM_125_REQUIRED: '1', CHROMIUM_125_EXECUTABLE: process.execPath });
  assert.equal(wrongBinary.status, 1);
  assert.match(wrongBinary.stderr, /브라우저 버전을 읽지 못했습니다|Chromium 125.*버전/);
});

test('하한 통합 검사는 이름 필터가 #1293을 제외해도 실행 파일 누락을 실패로 처리한다', () => {
  const result = runNode(['--test', '--test-reporter=tap', INTEGRATION], {
    CHROMIUM_125_REQUIRED: '1',
    TEST_NAME_FILTER: 'does not match any scenario',
    PLAYWRIGHT_BROWSERS_PATH: path.join(os.tmpdir(), 'no-bundled-browser'),
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /not ok 1 .*#1293/);
  assert.match(result.stdout, /CHROMIUM_125_EXECUTABLE.*폴백하지 않습니다/);
  assert.match(result.stdout, /^# tests 1$/m);
});

test('하한 통합 검사는 지정한 경로에 실행 파일이 없으면 다른 브라우저를 열지 않는다', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chromium-125-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const executable = path.join(dir, 'missing-chromium');
  const env = { CHROMIUM_125_REQUIRED: '1', CHROMIUM_125_EXECUTABLE: executable };
  const verified = runNode([SCRIPT], env);
  assert.equal(verified.status, 1);
  assert.match(verified.stderr, /실행 파일이 없습니다: .*missing-chromium/);

  const integrated = runNode(['--test', '--test-reporter=tap', INTEGRATION], env);
  assert.equal(integrated.status, 1, integrated.stderr);
  assert.match(integrated.stdout, /not ok 1 .*#1293/);
  assert.match(integrated.stdout, /executable doesn't exist at .*missing-chromium/);
});

test('기본 자동 연결 두 곳은 공통 필터를 쓰고 프레임 읽기용 자동 연결은 iframe만 포함한다', () => {
  const controller = fs.readFileSync(path.join(ROOT, 'extension', 'agent', 'cdp', 'cdp-session-manager.js'), 'utf8');
  const filter = controller.match(/const AUTO_ATTACH_TARGET_FILTER = \[([\s\S]*?)\];/)?.[1];
  assert.ok(filter, 'AUTO_ATTACH_TARGET_FILTER 선언이 없습니다.');
  assert.deepEqual(filter.trim().split(/\r?\n/).map((line) => line.trim()), [
    "{ type: 'iframe', exclude: false },",
    "{ type: 'page', exclude: false },",
    "{ type: 'worker', exclude: false },",
    "{ type: 'service_worker', exclude: false },",
    '{ exclude: true },',
  ]);
  const calls = [...controller.matchAll(/this\.sendCommand\((\w+), 'Target\.setAutoAttach', \{([^]*?)\n\s*\}/g)];
  assert.deepEqual(calls.map(([, owner, options]) => [
    owner,
    options.match(/flatten: true,\s*\n\s*filter: (.+),/)?.[1],
  ]), [
    ['target', 'AUTO_ATTACH_TARGET_FILTER'],
    ['child', 'AUTO_ATTACH_TARGET_FILTER'],
    ['owner', "[{ type: 'iframe' }, { exclude: true }]"],
  ]);
});
