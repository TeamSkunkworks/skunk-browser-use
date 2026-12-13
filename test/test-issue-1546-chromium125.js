import assert from 'node:assert/strict';
import fs from 'node:fs';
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

function jobBlock(ciText, jobId) {
  const lines = ciText.split(/\r?\n/);
  const start = lines.findIndex((line) => line === `  ${jobId}:`);
  assert.notEqual(start, -1, `CI job not found: ${jobId}`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^  [A-Za-z0-9_-]+:\s*$/.test(line));
  return (end === -1 ? rest : rest.slice(0, end)).join('\n');
}

function runChecker(env) {
  const clean = { ...process.env };
  delete clean.CHROMIUM_125_EXECUTABLE;
  delete clean.CHROMIUM_125_REQUIRED;
  return spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8', env: { ...clean, ...env } });
}

test('Chromium 버전 문자열에서 주버전을 읽고 하한과 어긋난 버전을 거부한다', () => {
  assert.equal(parseChromiumMajor('Chromium 125.0.6422.26'), 125);
  assert.equal(parseChromiumMajor('125.0.6422.61'), 125);
  assert.equal(parseChromiumMajor('Google Chrome 158.0.0.0'), 158);
  assert.equal(parseChromiumMajor('버전 없음'), null);
  assert.equal(minimumChromiumMajor(), 125);
  assert.equal(assertChromiumVersion('Chromium 125.0.6422.26', 125), 125);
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
  const missing = runChecker({ CHROMIUM_125_REQUIRED: '1' });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /CHROMIUM_125_EXECUTABLE/);

  const skipped = runChecker({});
  assert.equal(skipped.status, 0);
  assert.match(skipped.stdout, /건너뜁니다/);

  const wrongBinary = runChecker({ CHROMIUM_125_REQUIRED: '1', CHROMIUM_125_EXECUTABLE: process.execPath });
  assert.equal(wrongBinary.status, 1);
  assert.match(wrongBinary.stderr, /Chromium 125.*버전/);
});

test('CI는 Chromium 125 전용 잡에서 #1293 시나리오만 엄격하게 실행하고 최신 검사는 유지한다', () => {
  const ci = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  const floor = jobBlock(ci, 'chromium-125');

  assert.match(floor, /playwright@1\.44\.1/);
  assert.match(floor, /PLAYWRIGHT_BROWSERS_PATH=.*ms-playwright-125/);
  assert.match(floor, /node scripts\/check-chromium-125\.js/);
  assert.match(floor, /CHROMIUM_125_REQUIRED:\s*'1'/);
  assert.match(floor, /CHROMIUM_125_EXECUTABLE:.*steps\.chromium-125\.outputs\.executable/);
  assert.match(floor, /TEST_NAME_FILTER:.*1293/);
  assert.match(floor, /test\/test-chromium-integration\.js/);
  assert.match(floor, /GITHUB_STEP_SUMMARY/);
  assert.doesNotMatch(floor, /continue-on-error:\s*true/);

  const latest = jobBlock(ci, 'test');
  assert.match(latest, /npm run test:chromium/);
  assert.doesNotMatch(latest, /CHROMIUM_125_REQUIRED/);
});

test('통합 테스트는 하한 실행 파일을 해석하고 열린 브라우저 버전을 확인한다', () => {
  const integration = fs.readFileSync(path.join(ROOT, 'test', 'test-chromium-integration.js'), 'utf8');
  assert.match(integration, /resolveChromium125Executable\(process\.env\)/);
  assert.match(integration, /expectedChromiumMajor/);
  assert.match(integration, /assertChromiumVersion\(version, options\.expectedChromiumMajor\)/);
  assert.match(integration, /const version = context\.browser\(\)\?\.version\(\) \|\| '';/);
  assert.doesNotMatch(integration, /\.browser\(\)\?\.version\s*\|\|/);
  assert.match(integration, /run\('[^']*\(#1293\)'/);
  assert.match(integration, /\(#1293\)[\s\S]{0,800}?await page\.reload\(\);/);
});

test('디버거 자동 연결은 모든 세션에서 iframe과 워커를 명시적으로 포함한다', () => {
  const controller = fs.readFileSync(path.join(ROOT, 'extension', 'agent', 'cdp-controller.js'), 'utf8');
  assert.equal((controller.match(/flatten: true,\s*\n\s*filter:/g) || []).length, 3);
  assert.match(controller, /\{ type: 'iframe', exclude: false \}/);
  assert.match(controller, /\{ type: 'service_worker', exclude: false \}/);
});
