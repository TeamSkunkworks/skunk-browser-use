import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildIdentityRow, renderDiagnosticRows } from '../extension/connection-diagnostics.js';
import { MESSAGE_CONTRACT_ID, extensionRevision } from '../extension/build-identity.js';
import { setLocale } from '../extension/i18n.js';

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

test('compatible drift names the stale side, and a contract mismatch is not the same version', async () => {
  setLocale('ko');
  const loaded = await extensionRevision();
  assert.match(loaded, /^[a-f0-9]{12}$/);
  assert.equal(await extensionRevision(), loaded);

  const bridgeStale = await buildIdentityRow({
    bridgeRevision: LOADED,
    bridgeSourceRevision: OTHER,
    extensionSourceRevision: loaded,
    messageContract: MESSAGE_CONTRACT_ID,
    error: TOKEN,
    cliPath: SECRET_PATH,
  });
  assert.equal(bridgeStale.state, 'warn');
  assert.match(bridgeStale.value, new RegExp(`확장 프로그램 ${loaded}`));
  assert.match(bridgeStale.value, new RegExp(`브리지 ${LOADED}`));
  assert.notEqual(bridgeStale.value, loaded);
  assert.match(bridgeStale.guidance, /브리지를 다시 시작/);
  assert.doesNotMatch(bridgeStale.guidance, /확장 프로그램을 새로고침하세요/);

  const extensionStale = await buildIdentityRow({
    bridgeRevision: OTHER,
    bridgeSourceRevision: OTHER,
    extensionSourceRevision: LOADED,
    messageContract: MESSAGE_CONTRACT_ID,
  });
  assert.equal(extensionStale.state, 'warn');
  assert.match(extensionStale.guidance, /확장 프로그램을 새로고침/);
  assert.doesNotMatch(extensionStale.guidance, /브리지를 다시 시작/);

  const mismatch = await buildIdentityRow({
    bridgeRevision: loaded,
    bridgeSourceRevision: loaded,
    extensionSourceRevision: loaded,
    messageContract: 'bridge-messages-2',
  });
  assert.equal(mismatch.state, 'fail');
  assert.doesNotMatch(`${mismatch.value} ${mismatch.guidance}`, /같은 버전|same version|1\.0\.0/);
  assert.match(mismatch.guidance, /메시지 계약/);

  const unknown = await buildIdentityRow({ messageContract: MESSAGE_CONTRACT_ID });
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
