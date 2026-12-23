import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { formatIdentityRow, renderDiagnosticRows } from '../extension/connection/connection-diagnostics.js';
import { BRIDGE_SHARED_SOURCES, EXTENSION_SOURCES, MESSAGE_CONTRACT_ID, extensionRevision } from '../extension/build-identity.js';
import { extensionSourceRevision } from '../bridge/build-identity.js';
import { setLocale } from '../extension/shared/i18n.js';

const LOADED = 'aaaaaaaaaaaa';
const OTHER = 'bbbbbbbbbbbb';
const TOKEN = 'super-secret-token';
const SECRET_PATH = 'C:\\Users\\secret\\bridge\\secret.token';

function element(name) {
  return {
    nodeName: name,
    children: [],
    className: '',
    textContent: '',
    scope: '',
    append(...kids) { this.children.push(...kids); },
    setAttribute() {},
    classList: { add() {} },
  };
}

function render(row) {
  const tbody = { replaceChildren(...nodes) { this.nodes = nodes; } };
  renderDiagnosticRows(tbody, [row], { createElement: element });
  const texts = [];
  const walk = (node) => {
    texts.push(node.textContent || '');
    for (const child of node.children || []) walk(child);
  };
  for (const node of tbody.nodes) walk(node);
  return texts.join('\n');
}

test('matching revisions are ok, and both sides can be stale together', () => {
  setLocale('ko');
  const matching = formatIdentityRow({
    bridgeRevision: LOADED,
    bridgeSourceRevision: LOADED,
    extensionSourceRevision: LOADED,
    messageContract: MESSAGE_CONTRACT_ID,
  }, { loadedRevision: LOADED });
  assert.equal(matching.state, 'ok');
  assert.equal(matching.guidance, '');

  const bothStale = formatIdentityRow({
    bridgeRevision: LOADED,
    bridgeSourceRevision: OTHER,
    extensionSourceRevision: OTHER,
    messageContract: MESSAGE_CONTRACT_ID,
  }, { loadedRevision: LOADED });
  assert.equal(bothStale.state, 'warn');
  assert.match(bothStale.guidance, /확장 프로그램을 새로고침/);
  assert.match(bothStale.guidance, /브리지를 다시 시작/);
});

test('compatible drift names the stale side, and a contract mismatch is not the same version', async () => {
  setLocale('ko');
  const loaded = await extensionRevision();
  assert.match(loaded, /^[a-f0-9]{12}$/);
  assert.equal(await extensionRevision(), loaded);

  const bridgeStale = formatIdentityRow({
    bridgeRevision: LOADED,
    bridgeSourceRevision: OTHER,
    extensionSourceRevision: loaded,
    messageContract: MESSAGE_CONTRACT_ID,
    error: TOKEN,
    cliPath: SECRET_PATH,
  }, { loadedRevision: loaded });
  assert.equal(bridgeStale.state, 'warn');
  assert.match(bridgeStale.value, new RegExp(`확장 프로그램 ${loaded}`));
  assert.match(bridgeStale.value, new RegExp(`브리지 ${LOADED}`));
  assert.notEqual(bridgeStale.value, loaded);
  assert.match(bridgeStale.guidance, /브리지를 다시 시작/);
  assert.doesNotMatch(bridgeStale.guidance, /확장 프로그램을 새로고침하세요/);

  const extensionStale = formatIdentityRow({
    bridgeRevision: OTHER,
    bridgeSourceRevision: OTHER,
    extensionSourceRevision: LOADED,
    messageContract: MESSAGE_CONTRACT_ID,
  }, { loadedRevision: loaded });
  assert.equal(extensionStale.state, 'warn');
  assert.match(extensionStale.guidance, /확장 프로그램을 새로고침/);
  assert.doesNotMatch(extensionStale.guidance, /브리지를 다시 시작/);

  const mismatch = formatIdentityRow({
    bridgeRevision: loaded,
    bridgeSourceRevision: loaded,
    extensionSourceRevision: loaded,
    messageContract: 'bridge-messages-1',
  }, { loadedRevision: loaded });
  assert.equal(mismatch.state, 'fail');
  assert.doesNotMatch(`${mismatch.value} ${mismatch.guidance}`, /같은 버전|same version|1\.0\.0/);
  assert.match(mismatch.guidance, /메시지 계약/);

  const unknown = formatIdentityRow({ messageContract: MESSAGE_CONTRACT_ID }, { loadedRevision: loaded });
  assert.equal(unknown.state, 'warn');
  assert.match(unknown.value, /알 수 없음/);
  assert.doesNotMatch(unknown.value, new RegExp(`브리지 ${loaded}`));
  assert.notEqual(unknown.value, loaded);
  assert.notEqual(unknown.value, mismatch.value);

  const rendered = [
    render(bridgeStale),
    render(extensionStale),
    render(mismatch),
    render(unknown),
  ].join('\n');
  assert.equal(rendered.includes(TOKEN), false);
  assert.equal(rendered.includes(SECRET_PATH), false);
  assert.equal(rendered.includes('secret.token'), false);
  assert.doesNotMatch(rendered, /[A-Za-z]:\\|\bUsers\b|file:\/\//);
});

test('an unknown loaded extension revision is a warning, not the same version', () => {
  setLocale('ko');
  const extensionUnknown = formatIdentityRow({
    bridgeRevision: LOADED,
    bridgeSourceRevision: LOADED,
    extensionSourceRevision: LOADED,
    messageContract: MESSAGE_CONTRACT_ID,
  }, { loadedRevision: null });
  assert.equal(extensionUnknown.state, 'warn');
  assert.match(extensionUnknown.value, new RegExp(`확장 프로그램 알 수 없음 · 브리지 ${LOADED}`));
  assert.match(extensionUnknown.guidance, /확장 프로그램 빌드를 확인하지 못했습니다/);
  assert.doesNotMatch(extensionUnknown.guidance, /브리지를 다시 시작/);

  const bothUnknown = formatIdentityRow({
    messageContract: MESSAGE_CONTRACT_ID,
  }, { loadedRevision: 'not-a-revision' });
  assert.equal(bothUnknown.state, 'warn');
  assert.match(bothUnknown.guidance, /모두 확인하지 못했습니다/);

  setLocale('en');
  const english = formatIdentityRow({
    bridgeRevision: LOADED,
    bridgeSourceRevision: LOADED,
    extensionSourceRevision: LOADED,
    messageContract: MESSAGE_CONTRACT_ID,
  }, { loadedRevision: null });
  assert.equal(english.state, 'warn');
  assert.equal(english.label, 'Build');
  assert.match(english.value, new RegExp(`extension unknown · bridge ${LOADED}`));
  assert.match(english.guidance, /loaded extension build could not be read/);
});

test('bridge and extension calculate the extension source revision identically', async () => {
  assert.equal(extensionSourceRevision(), await extensionRevision());
});

test('EXTENSION_SOURCES lists every extension file except fonts and icons', () => {
  const extensionDir = fileURLToPath(new URL('../extension/', import.meta.url));
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) found.push(path.relative(extensionDir, full).split(path.sep).join('/'));
    }
  };
  walk(extensionDir);
  const expected = found
    .filter((name) => !name.startsWith('fonts/') && !name.startsWith('icons/'))
    .filter((name) => !name.split('/').some((part) => part.startsWith('.')))
    .sort();
  assert.deepEqual([...EXTENSION_SOURCES].sort(), expected);
});

test('BRIDGE_SHARED_SOURCES lists every extension file the bridge loads', () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const readImports = (rel) => [...fs.readFileSync(path.join(root, ...rel.split('/')), 'utf8')
    .matchAll(/(?:from|import|import\()\s*['"](\.[^'"]+)['"]/g)]
    .map(([, spec]) => path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec)));
  const found = new Set();
  const visited = new Set();
  const queue = fs.readdirSync(path.join(root, 'bridge'), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'));
  while (queue.length) {
    const rel = queue.pop();
    if (visited.has(rel)) continue;
    visited.add(rel);
    for (const imp of readImports(rel)) {
      if (!imp.startsWith('extension/')) continue;
      found.add(imp.slice('extension/'.length));
      queue.push(imp);
    }
  }
  assert.deepEqual([...BRIDGE_SHARED_SOURCES].sort(), [...found].sort());
  const packaged = new Set(EXTENSION_SOURCES);
  assert.deepEqual([...found].filter((name) => !packaged.has(name)), [], 'shared sources must also ship with the extension');
});

async function copyBuildSources(t) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'build-identity-'));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  fs.writeFileSync(path.join(fixture, 'package.json'), '{"type":"module"}');
  const bridgeDir = path.join(fixture, 'bridge');
  const extensionDir = path.join(fixture, 'extension');
  fs.cpSync(path.join(root, 'bridge'), bridgeDir, { recursive: true });
  for (const name of new Set(['build-constants.js', ...BRIDGE_SHARED_SOURCES])) {
    const target = path.join(extensionDir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(root, 'extension', name), target);
  }
  const identity = await import(pathToFileURL(path.join(bridgeDir, 'build-identity.js')).href);
  return { bridgeDir, extensionDir, ...identity };
}

test('bridgeRevision stays at the revision captured when the module loaded', async (t) => {
  const { bridgeDir, bridgeRevision, bridgeSourceRevision } = await copyBuildSources(t);
  t.mock.timers.enable({ apis: ['Date'] });
  const rootProbe = path.join(bridgeDir, 'zzz-build-identity-probe.js');
  const nestedProbe = path.join(bridgeDir, 'backends', 'zzz-build-identity-nested-probe.js');
  const running = bridgeRevision();
  assert.equal(running, bridgeSourceRevision());
  for (const probe of [rootProbe, nestedProbe]) {
    try {
      fs.writeFileSync(probe, 'export const probe = 1;\n');
      t.mock.timers.tick(1_000);
      assert.notEqual(bridgeSourceRevision(), running);
      assert.equal(bridgeRevision(), running);
    } finally {
      fs.rmSync(probe, { force: true });
    }
    t.mock.timers.tick(1_000);
    assert.equal(bridgeSourceRevision(), running);
  }
});

test('bridgeRevision covers shared extension files the bridge loads', async (t) => {
  const { extensionDir, bridgeRevision, bridgeSourceRevision } = await copyBuildSources(t);
  t.mock.timers.enable({ apis: ['Date'] });
  const shared = path.join(extensionDir, 'shared', 'exec-scope.js');
  const original = fs.readFileSync(shared);
  const running = bridgeRevision();
  assert.equal(running, bridgeSourceRevision());
  try {
    fs.appendFileSync(shared, '\nexport const revisionProbe = true;\n');
    t.mock.timers.tick(1_000);
    assert.notEqual(bridgeSourceRevision(), running);
    assert.equal(bridgeRevision(), running);
  } finally {
    fs.writeFileSync(shared, original);
  }
  t.mock.timers.tick(1_000);
  assert.equal(bridgeSourceRevision(), running);
});

test('repeated source revision checks avoid filesystem work until the short cache expires', async (t) => {
  const { extensionDir, bridgeSourceRevision, extensionSourceRevision } = await copyBuildSources(t);
  t.mock.timers.enable({ apis: ['Date'] });
  const stat = t.mock.method(fs, 'statSync');
  const readdir = t.mock.method(fs, 'readdirSync');
  const revisions = () => [bridgeSourceRevision(), extensionSourceRevision()];

  const original = revisions();
  assert.ok(original.every((revision) => typeof revision === 'string'));
  fs.appendFileSync(path.join(extensionDir, 'shared', 'exec-scope.js'), '\n// revision probe\n');
  t.mock.timers.tick(999);
  const filesystemCalls = () => [stat.mock.callCount(), readdir.mock.callCount()];
  const before = filesystemCalls();
  assert.deepEqual(revisions(), original);
  assert.deepEqual(filesystemCalls(), before);

  t.mock.timers.tick(1);
  const changed = revisions();
  assert.notEqual(changed[0], original[0]);
  assert.notEqual(changed[1], original[1]);
  const refreshed = filesystemCalls();
  assert.deepEqual(revisions(), changed);
  assert.deepEqual(filesystemCalls(), refreshed);
});
