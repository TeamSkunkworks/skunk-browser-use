import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isMainModule } from '../bridge/core/main-module.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function minimumChromiumMajor() {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', 'manifest.json'), 'utf8'));
  const major = Number.parseInt(manifest.minimum_chrome_version, 10);
  if (!Number.isInteger(major)) throw new Error(`manifest.json의 minimum_chrome_version을 읽지 못했습니다: ${manifest.minimum_chrome_version}`);
  return major;
}

export function parseChromiumMajor(versionText) {
  const text = String(versionText ?? '');
  const full = text.match(/(\d+)\.\d+\.\d+/);
  if (full) return Number.parseInt(full[1], 10);
  const short = text.match(/(\d+)\.\d+/);
  return short ? Number.parseInt(short[1], 10) : null;
}

export function isChromium125Required(env = process.env) {
  const value = String(env.CHROMIUM_125_REQUIRED ?? '').trim().toLowerCase();
  return value === '1' || value === 'true';
}

export function resolveChromium125Executable(env = process.env) {
  const executable = String(env.CHROMIUM_125_EXECUTABLE ?? '').trim();
  if (executable) return executable;
  if (isChromium125Required(env)) {
    throw new Error('Chromium 125 실행이 필요한데 CHROMIUM_125_EXECUTABLE이 없습니다. 최신 Chromium으로 폴백하지 않습니다.');
  }
  return undefined;
}

export function assertChromiumVersion(versionText, expectedMajor) {
  const text = String(versionText ?? '').trim();
  const major = parseChromiumMajor(text);
  if (major === null) throw new Error(`브라우저 버전을 읽지 못했습니다: ${text}`);
  if (major !== expectedMajor) {
    throw new Error(`Chromium ${expectedMajor}이 필요한 실행에서 버전 ${major} 브라우저가 열렸습니다: ${text}`);
  }
  return major;
}

async function versionFromBrowser(executable) {
  let playwright;
  try {
    playwright = await import('playwright');
  } catch {
    throw new Error(`브라우저 버전을 읽지 못했습니다: ${executable}`);
  }
  let browser;
  try {
    browser = await playwright.chromium.launch({
      executablePath: executable,
      headless: false,
      args: ['--headless=new'],
      timeout: 10000,
    });
    return browser.version();
  } catch (error) {
    throw new Error(`브라우저 버전을 읽지 못했습니다: ${executable}: ${String(error?.message || error).split(/\r?\n/)[0]}`);
  } finally {
    await browser?.close().catch(() => {});
  }
}

export async function verifyChromium125Executable(env = process.env) {
  const executable = resolveChromium125Executable(env);
  if (!executable) return null;
  if (!fs.existsSync(executable)) throw new Error(`Chromium 125 실행 파일이 없습니다: ${executable}`);
  let version;
  if (process.platform !== 'win32') {
    const result = spawnSync(executable, ['--version'], { encoding: 'utf8', timeout: 10000 });
    if (result.error) throw new Error(`Chromium 125 실행 파일 버전을 읽지 못했습니다: ${executable}: ${result.error.message}`);
    if (result.status !== 0) throw new Error(`Chromium 125 실행 파일 버전 확인에 실패했습니다: ${executable}`);
    version = String(result.stdout || result.stderr || '').trim().split(/\r?\n/)[0];
  }
  if (parseChromiumMajor(version) === null) version = await versionFromBrowser(executable);
  assertChromiumVersion(version, minimumChromiumMajor());
  return { executable, version };
}

const USAGE = 'Usage: node scripts/check-chromium-125.js [--help|-h]';

if (isMainModule(import.meta.url)) {
  try {
    const argv = process.argv.slice(2);
    if (argv.includes('--help') || argv.includes('-h')) {
      console.log(USAGE);
    } else if (argv.length > 0) {
      throw new Error(`Unknown option: ${argv[0]}\n${USAGE}`);
    } else {
      const result = await verifyChromium125Executable(process.env);
      if (!result) {
        console.log('CHROMIUM_125_EXECUTABLE이 없어 Chromium 125 검사를 건너뜁니다.');
      } else {
        console.log(`Chromium 125 실행 파일: ${result.executable}`);
        console.log(`브라우저 버전: ${result.version}`);
      }
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
