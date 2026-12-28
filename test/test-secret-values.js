import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runLocalAction } from '../bridge/local/local-actions.js';
import { AgentLoop } from '../extension/agent/loop/agent-loop.js';
import { QUERY_ACTION_HISTORY_LIMIT } from '../extension/shared/query-action-limits.js';
import { freezeSnapshotTree } from '../extension/agent/snapshot/dom-snapshot.js';
import { flatTextOf } from '../extension/agent/snapshot/snapshot-masking.js';
import { CdpController, scrubSecretText, scrubSnapshotOutput } from '../extension/agent/cdp/cdp-controller.js';
import { handleMcpPanelRequest } from '../extension/mcp/mcp-panel.js';
import { buildFindScript } from '../extension/agent/page-scripts/read.js';
import { createSecretVault, normalizeSecretValues } from '../extension/settings/secret-values.js';
import { formatHistoryExport } from '../extension/history/history-export.js';
import { buildTurnRecord } from '../extension/history/run-history.js';
import { createSecretSettings, parseSecretDomains } from '../extension/settings/secret-settings.js';

const SECRET = 'Vault-Pass-7Qz!';
const OTHER = 'Second-Token-93Lm';
const LOGIN = 'https://login.example.com/session';
const PW_ON_LOGIN = [{ name: 'pw', value: SECRET, domains: ['login.example.com'] }];

test('console masks secrets before clipping messages, trace text and stack fields', async (t) => {
  const chrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = chrome; });
  let log;
  globalThis.chrome = {
    runtime: { lastError: null },
    debugger: {
      attach: async () => {},
      detach: async () => {},
      sendCommand: (_target, _method, _params, callback) => callback({}),
      onEvent: { addListener: (listener) => { log = listener; }, removeListener() {} },
    },
  };
  const controller = new CdpController();
  controller.secretVault = createSecretVault(PW_ON_LOGIN);
  const emit = (type, value, callFrames) => log({ tabId: 1 }, 'Runtime.consoleAPICalled', {
    type, executionContextId: 1, args: [{ type: 'string', value }], stackTrace: { callFrames },
  });
  try {
    await controller.beginSession(1);
    log({ tabId: 1 }, 'Runtime.executionContextCreated', { context: { id: 1, origin: LOGIN } });
    const prefix = 'x'.repeat(494);
    emit('log', prefix + SECRET);
    const tracePrefix = 'y'.repeat(273);
    const fn = 'f'.repeat(34);
    const url = 'https://example.com/'.padEnd(54, 'u');
    emit('trace', tracePrefix + SECRET, [{ functionName: fn + SECRET, url: url + SECRET }]);
    assert.equal(controller.consoleLogs[0].text, prefix + '{{secr');
    assert.equal(controller.consoleLogs[1].text,
      `${tracePrefix}{{secr at ${fn}{{secr (${url}{{secr:0:0)`);
  } finally {
    await controller.endSession();
  }
});

test('file reads mask both sides of a split secret without moving byte cursors', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'secret-read-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'sample.txt');
  const text = `한:${SECRET}:ok`;
  await writeFile(path, text);
  const loop = new AgentLoop();
  loop.scope = 'local-read';
  loop.secretVault = createSecretVault(PW_ON_LOGIN);
  loop.bridgeClient = {
    async runLocalAction(action, scope) {
      assertNoLeak(JSON.stringify(action), [SECRET]);
      return { success: true, detail: await runLocalAction(action, { scope }) };
    },
  };
  const read = async (maxLength, cursor) => (
    await loop.runLocalAction({ action: 'read_file', path, maxLength, cursor })
  ).detail;
  const total = Buffer.byteLength(text);
  const first = await read(8);
  assert.equal(first, `한:…\n[truncated: ${total} bytes total, next cursor 10]`);
  const middle = await read(4, first.match(/next cursor (\d+)/)[1]);
  assert.equal(middle, `…\n[truncated: ${total} bytes total, next cursor 14]`);
  assert.equal(await read(20, middle.match(/next cursor (\d+)/)[1]), '…:ok');
});

const FIELDS = [
  { ref: 1, tag: 'input', role: 'textbox', type: 'text', ariaLabel: 'Email', text: '', value: '', context: { kind: 'region', text: 'Login' }, flags: {} },
  { ref: 2, tag: 'input', role: 'textbox', type: 'password', ariaLabel: 'Password', text: '', value: '', context: { kind: 'region', text: 'Login' }, flags: { isPassword: true } },
];

function assertNoLeak(exposed, secrets) {
  for (const secret of secrets) {
    assert.equal(exposed.includes(secret), false, 'a secret literal left the page boundary');
  }
}

function genericFailure(...secrets) {
  return (error) => error instanceof Error && secrets.every((secret) => !String(error.message).includes(secret));
}

function failureWithCode(code) {
  return (error) => error instanceof Error && error.message === code && !error.message.includes(SECRET);
}

function createPage(tab, { visibleText = 'Login form', fields = FIELDS } = {}) {
  const page = { typed: [], formInputs: [] };
  page.cdp = {
    beginSession: async () => {},
    endSession: async () => {},
    takeSnapshot: async () => ({
      url: tab.url,
      title: tab.title,
      visibleText,
      interactiveElements: fields.map((field) => ({ ...field })),
    }),
    type: async (_tabId, params) => {
      page.typed.push(params);
      return { ok: true };
    },
    formInput: async (_tabId, params) => {
      page.formInputs.push(params);
      return { ok: true };
    },
    click: async () => ({ ok: true }),
    runPageScript: async () => ({ ok: true, detail: '' }),
  };
  return page;
}

function scriptedBridge(actions) {
  const queue = [...actions];
  const bridge = {
    serialized: [],
    goals: [],
    async queryAction(query) {
      bridge.serialized.push(JSON.stringify(query));
      bridge.goals.push(query.goal);
      const next = queue.length > 0 ? queue.shift() : actions[actions.length - 1];
      return { success: true, action: structuredClone(next) };
    },
    stop() {},
  };
  return bridge;
}

async function runAgent({ url, entries, actions, goal = 'Sign in', visibleText, maxSteps = 12, cdpOverride, fields }) {
  const tab = { id: 1, windowId: 1, url, title: 'Login' };
  const previousChrome = globalThis.chrome;
  const navigations = [];
  globalThis.chrome = {
    tabs: {
      get: async () => tab,
      query: async () => [tab],
      update: async (_id, { url: dest }) => { if (dest) navigations.push(dest); return tab; },
      create: async ({ url: dest }) => { navigations.push(dest); return { ...tab, id: 2, url: dest }; },
    },
    storage: { local: { get: async () => ({ secretValues: entries }) } },
  };
  try {
    const page = createPage(tab, { visibleText, fields });
    const bridge = scriptedBridge(actions);
    const observed = [];
    const record = (entry) => observed.push(JSON.stringify(entry));
    const loop = new AgentLoop({
      cdpController: cdpOverride ?? page.cdp,
      onStepLog: record,
      onStatusChange: record,
      onObservation: record,
      onMetrics: record,
    });
    const result = await loop.start({
      goal,
      targetTabId: tab.id,
      bridgeClient: bridge,
      vision: false,
      maxSteps,
    });
    const exposed = [JSON.stringify(result), JSON.stringify(loop.history), ...observed, ...bridge.serialized].join('\n');
    return { result, page, bridge, exposed, navigations };
  } finally {
    globalThis.chrome = previousChrome;
  }
}

test('a click on an element with a registered secret in its identity is not saved for replay', async () => {
  const actions = [{ action: 'click', ref: 1 }, { action: 'done', message: 'Finished' }];
  for (const identity of [{ ariaLabel: SECRET }, { context: { kind: 'region', text: SECRET } }]) {
    const { result } = await runAgent({
      url: LOGIN,
      entries: PW_ON_LOGIN,
      actions,
      fields: [{ ref: 1, tag: 'button', text: 'Continue', ...identity }],
    });
    assert.equal(result.success, true);
    assert.equal(result.replayPath, null);
  }
});

for (const action of ['navigate', 'new_tab']) {
  test(`${action} blocks URLs containing a registered secret before calling Chrome`, async () => {
    const spacedSecret = 'Vault-Pass 7Qz!';
    for (const [secret, query] of [
      [SECRET, `key=${SECRET}`],
      [SECRET, `key=${SECRET.replace('!', '%21')}`],
      [spacedSecret, 'key=Vault-Pass+7Qz%21'],
      [spacedSecret, 'Vault-Pass+7Qz!=1'],
    ]) {
      const { result, navigations, exposed } = await runAgent({
        url: LOGIN,
        entries: [{ ...PW_ON_LOGIN[0], value: secret }],
        actions: [{ action, url: `https://login.example.com/next?${query}` }, { action: 'done', message: 'Finished' }],
      });
      assert.equal(result.success, true);
      assert.deepEqual(navigations, []);
      assert.match(exposed, /secret_in_navigation_url/);
      assertNoLeak(exposed, [secret]);
    }
  });
}

function controllerOn(url, entries) {
  const controller = new CdpController();
  controller.secretVault = createSecretVault(entries);
  const evaluated = [];
  const typed = [];
  controller.withSession = async (_tabId, fn) => fn({ tabId: 1 });
  controller.scopeStrict = async () => ({ ok: true, scoped: { target: { tabId: 1 }, contextId: 7 } });
  controller.evaluate = async (_target, expression) => {
    evaluated.push(expression);
    if (expression === 'location.href') return url;
    return { ok: true, detail: 'stub' };
  };
  controller.typeInScope = async (_rootTarget, _scoped, args) => {
    typed.push(args);
    return { ok: true };
  };
  return { controller, evaluated, typed };
}

test('normalizeSecretValues drops entries with an empty value, an empty or control-character name, or a duplicate name', () => {
  const normalized = normalizeSecretValues([
    { name: 'empty', value: '', domains: [] },
    { name: '   ', value: OTHER, domains: [] },
    { name: 'p\r\nw', value: OTHER, domains: [] },
    { name: 'p{w}', value: OTHER, domains: [] },
    { name: 'pw', value: SECRET, domains: [] },
    { name: 'pw', value: OTHER, domains: [] },
  ]);
  assert.deepEqual(normalized, [{ name: 'pw', value: SECRET, domains: [] }]);
});

test('normalizeSecretValues drops blank values and values under three characters but keeps the typed value exact', () => {
  const normalized = normalizeSecretValues([
    { name: 'blank', value: '   ', domains: [] },
    { name: 'tabs', value: '\t\n', domains: [] },
    { name: 'short', value: '12', domains: [] },
    { name: 'cvc', value: '123', domains: [] },
    { name: 'padded', value: ' 123 ', domains: [] },
  ]);
  assert.deepEqual(normalized, [
    { name: 'cvc', value: '123', domains: [] },
    { name: 'padded', value: ' 123 ', domains: [] },
  ]);
});

test('a malformed domain drops the whole entry instead of making it unrestricted', () => {
  const entries = [{ name: 'pw', value: SECRET, domains: ['bad host/path'] }];
  const vault = createSecretVault(entries);
  assert.equal(vault.entries.find((entry) => entry.name === 'pw'), undefined);
  assert.throws(() => vault.resolve('{{secret:pw}}', 'https://anything.example.org/'), failureWithCode('secret_not_found'));
});

test('domain strings are split on commas and spaces into an exact allowlist', () => {
  const vault = createSecretVault([{ name: 'pw', value: SECRET, domains: 'login.example.com, other.example.net' }]);
  assert.equal(vault.resolve('{{secret:pw}}', 'https://login.example.com/'), SECRET);
  assert.equal(vault.resolve('{{secret:pw}}', 'https://other.example.net/'), SECRET);
  assert.throws(() => vault.resolve('{{secret:pw}}', 'https://third.example.com/'), failureWithCode('secret_domain_not_allowed'));
});

test('names are trimmed before placeholders are matched', () => {
  const vault = createSecretVault([{ name: '  pw  ', value: SECRET, domains: [] }]);
  assert.equal(vault.resolve('{{secret:pw}}', 'https://anything.example.org/'), SECRET);
});

test('resolve substitutes a placeholder on its exact hostname over http or https', () => {
  const vault = createSecretVault(PW_ON_LOGIN);
  assert.equal(vault.resolve('pw={{secret:pw}}', 'https://login.example.com/session?next=/home#top'), `pw=${SECRET}`);
  assert.equal(vault.resolve('pw={{secret:pw}}', 'http://login.example.com/'), `pw=${SECRET}`);
});

test('resolve compares hostnames case-insensitively but never by suffix or prefix', () => {
  const vault = createSecretVault(PW_ON_LOGIN);
  assert.equal(vault.resolve('{{secret:pw}}', 'https://LOGIN.Example.com/'), SECRET);
  for (const url of [
    'https://example.com/session',
    'https://app.login.example.com/session',
    'https://login.example.com.attacker.test/session',
    'https://evil-login.example.com/session',
    'https://login.example.com@attacker.test/session',
  ]) {
    assert.throws(() => vault.resolve('{{secret:pw}}', url), failureWithCode('secret_domain_not_allowed'), url);
  }
});

test('an empty domain list allows substitution on any http or https page', () => {
  const vault = createSecretVault([{ name: 'pw', value: SECRET, domains: [] }]);
  assert.equal(vault.resolve('{{secret:pw}}', 'https://anything.example.org/'), SECRET);
  assert.equal(vault.resolve('{{secret:pw}}', 'http://localhost:8080/form'), SECRET);
});

test('non-web pages never receive a substitution, even with an empty domain list', () => {
  const vault = createSecretVault([{ name: 'pw', value: SECRET, domains: [] }]);
  for (const url of ['file:///C:/login.html', 'javascript:alert(1)', 'data:text/html,<p>x</p>', 'chrome://settings/', 'not a url']) {
    assert.throws(() => vault.resolve('{{secret:pw}}', url), genericFailure(SECRET), url);
  }
});

test('an unregistered reference fails the whole text with a generic code', () => {
  const vault = createSecretVault([{ name: 'pw', value: SECRET, domains: [] }]);
  assert.throws(() => vault.resolve('{{secret:missing}}', LOGIN), failureWithCode('secret_not_found'));
  assert.throws(() => vault.resolve('ok {{secret:pw}} and {{secret:missing}}', LOGIN), failureWithCode('secret_not_found'));
});

test('text without placeholders passes through unchanged', () => {
  assert.equal(createSecretVault(PW_ON_LOGIN).resolve('plain text', LOGIN), 'plain text');
});

test('several placeholders in one text all resolve on an allowed host', () => {
  const vault = createSecretVault([
    { name: 'pw', value: SECRET, domains: ['login.example.com'] },
    { name: 'other', value: OTHER, domains: [] },
  ]);
  assert.equal(
    vault.resolve('{{secret:pw}} / {{secret:other}} / {{secret:pw}}', LOGIN),
    `${SECRET} / ${OTHER} / ${SECRET}`,
  );
});

test('resolve redacts a literal registered value before resolving, so it cannot bypass the domain check', () => {
  const vault = createSecretVault(PW_ON_LOGIN);
  assert.throws(() => vault.resolve(SECRET, 'https://example.com/'), failureWithCode('secret_domain_not_allowed'));
});

test('redact replaces registered values in nested strings and keeps other types', () => {
  const vault = createSecretVault(PW_ON_LOGIN);
  const input = {
    goal: `log in with ${SECRET}`,
    steps: [{ text: SECRET }, ['x', `${SECRET}!`]],
    count: 3,
    ok: true,
    none: null,
  };
  assert.deepEqual(vault.redact(input), {
    goal: 'log in with {{secret:pw}}',
    steps: [{ text: '{{secret:pw}}' }, ['x', '{{secret:pw}}!']],
    count: 3,
    ok: true,
    none: null,
  });
});

test('redact replaces values even on pages outside the secret domain list', () => {
  const vault = createSecretVault(PW_ON_LOGIN);
  assert.equal(vault.redact(`sent to attacker.test: ${SECRET}`), 'sent to attacker.test: {{secret:pw}}');
});

test('redact preserves existing references and leaves unknown ones alone', () => {
  const vault = createSecretVault(PW_ON_LOGIN);
  assert.equal(vault.redact(`{{secret:pw}} and ${SECRET}`), '{{secret:pw}} and {{secret:pw}}');
  assert.equal(vault.redact('{{secret:missing}}'), '{{secret:missing}}');
});

test('redact and redactChunk mask secrets inside unregistered references', () => {
  const vault = createSecretVault(PW_ON_LOGIN);
  const registered = '{{secret:pw}}';
  for (const [reference, masked] of [
    [`{{secret:${SECRET}}}`, `{{secret:${registered}}}`],
    [`{{secret:prefix_${SECRET}_suffix}}`, `{{secret:prefix_${registered}_suffix}}`],
  ]) {
    const text = `${reference} ${registered}`;
    const expected = `${masked} ${registered}`;
    assert.equal(vault.redact(text), expected);
    assert.equal(vault.redactChunk(text, false, false), expected);
    assert.equal(vault.redactChunk(text, true, true), expected);
    assert.equal(vault.redactChunk(`${SECRET.slice(-4)} ${text}`, true, false), `… ${expected}`);
    assert.equal(vault.redactChunk(`${text} ${SECRET.slice(0, 4)}`, false, true), `${expected} …`);
  }
});

test('registered references are preserved even when their names contain a secret value', () => {
  const vault = createSecretVault([{ name: 'prefix_abc_suffix', value: 'abc' }]);
  const reference = '{{secret:prefix_abc_suffix}}';
  assert.equal(vault.redact(reference), reference);
  assert.equal(vault.redactChunk(reference, false, false), reference);
  assert.equal(vault.redactChunk(`bc ${reference} ab`, true, true), `… ${reference} …`);
});

test('legacy values containing references are masked without changing non-colliding references', () => {
  const vault = createSecretVault([
    { name: 'regular', value: SECRET },
    { name: 'legacy', value: '{{secret:regular}}', domains: ['login.example.com'] },
    { name: 'wrapped', value: 'prefix {{secret:missing}} suffix' },
    { name: 'self', value: '{{secret:self}}' },
  ]);
  const input = `${SECRET} {{secret:regular}} prefix {{secret:missing}} suffix {{secret:self}}`;
  const masked = '… {{secret:legacy}} {{secret:wrapped}} …';
  assert.equal(vault.redact(input), masked);
  assert.equal(vault.redact(masked), masked);
  assert.equal(vault.resolve('{{secret:legacy}}', LOGIN), '{{secret:regular}}');
  assert.throws(() => vault.resolve('{{secret:regular}}', LOGIN), failureWithCode('secret_not_found'));
});

test('redact replaces the longest overlapping value first regardless of entry order', () => {
  const entries = [
    { name: 'short', value: 'tok', domains: [] },
    { name: 'long', value: 'tok-long-99', domains: [] },
  ];
  const text = 'tok-long-99 then tok';
  assert.equal(createSecretVault(entries).redact(text), '{{secret:long}} then {{secret:short}}');
  assert.equal(createSecretVault([...entries].reverse()).redact(text), '{{secret:long}} then {{secret:short}}');
});

test('redact matches secret values literally rather than as patterns', () => {
  const vault = createSecretVault([{ name: 're', value: 'p.a+s$(x)*', domains: [] }]);
  assert.equal(vault.redact('p.a+s$(x)* and pXa+s'), '{{secret:re}} and pXa+s');
});

test('type never reaches the page on a host outside the exact allowlist', async () => {
  for (const url of ['https://example.com/session', 'https://app.login.example.com/session', 'https://login.example.com.attacker.test/']) {
    const { controller, typed } = controllerOn(url, PW_ON_LOGIN);
    await assert.rejects(controller.type(1, { ref: 2, text: '{{secret:pw}}' }), failureWithCode('secret_domain_not_allowed'), url);
    assert.deepEqual(typed, [], url);
  }
});

test('type with an unknown reference fails before the page is touched', async () => {
  const { controller, typed } = controllerOn(LOGIN, PW_ON_LOGIN);
  await assert.rejects(controller.type(1, { ref: 2, text: '{{secret:missing}}' }), failureWithCode('secret_not_found'));
  assert.deepEqual(typed, []);
});

test('type with a literal value on a disallowed host is rejected and never reaches the page', async () => {
  const { controller, typed } = controllerOn('https://example.com/', PW_ON_LOGIN);
  await assert.rejects(controller.type(1, { ref: 2, text: SECRET }), failureWithCode('secret_domain_not_allowed'));
  assert.deepEqual(typed, []);
});

test('formInput never runs the page script on a host outside the exact allowlist', async () => {
  const { controller, evaluated } = controllerOn('https://login.example.com.attacker.test/', PW_ON_LOGIN);
  await assert.rejects(controller.formInput(1, { ref: 2, text: '{{secret:pw}}' }), failureWithCode('secret_domain_not_allowed'));
  assert.equal(evaluated.some((expression) => expression.includes(SECRET)), false);
});

test('a secret never reaches a non-web page even when its domain list is empty', async () => {
  const { controller, typed } = controllerOn('file:///C:/login.html', [{ name: 'pw', value: SECRET, domains: [] }]);
  await assert.rejects(controller.type(1, { ref: 2, text: '{{secret:pw}}' }), genericFailure(SECRET));
  assert.deepEqual(typed, []);
});

test('a literal secret in the goal reaches the bridge only as a placeholder', async () => {
  const { result, bridge, exposed } = await runAgent({
    url: LOGIN,
    entries: PW_ON_LOGIN,
    goal: `Sign in with ${SECRET} now`,
    actions: [{ action: 'done', message: `signed in with ${SECRET}` }],
  });
  assert.equal(result.success, true);
  assert.ok(bridge.goals[0].includes('{{secret:pw}}'));
  assertNoLeak(exposed, [SECRET, OTHER]);
});

test('a literal secret displayed on the page is redacted from the snapshot sent to the bridge', async () => {
  const { result, exposed } = await runAgent({
    url: LOGIN,
    entries: PW_ON_LOGIN,
    visibleText: `Your password is ${SECRET}`,
    actions: [{ action: 'done', message: 'read' }],
  });
  assert.equal(result.success, true);
  assertNoLeak(exposed, [SECRET]);
});

test('reference-shaped legacy values do not reach bridge queries, answers or run logs', async () => {
  const value = '{{secret:unregistered}}';
  const { result, exposed, bridge } = await runAgent({
    url: LOGIN,
    entries: [...PW_ON_LOGIN, { name: 'legacy', value }],
    visibleText: `Page: ${value} {{secret:pw}}`,
    actions: [{ action: 'done', message: `Answer: ${value} {{secret:pw}}` }],
  });
  assert.equal(result.message, 'Answer: {{secret:legacy}} {{secret:pw}}');
  assert.match(bridge.serialized.join('\n'), /Page: \{\{secret:legacy\}\} \{\{secret:pw\}\}/);
  assertNoLeak(exposed, [value]);
});

test('secret collisions preserve action names and target refs in single and batch execution', async () => {
  const tab = { url: LOGIN, title: 'Login' };
  const { cdp } = createPage(tab);
  cdp.takeSnapshot = async () => ({
    ...tab,
    visibleText: 'The page echoes click and 731',
    interactiveElements: [{ ...FIELDS[0], ref: '731', frameId: 'frame-a', sessionId: 'session-a' }],
  });
  const clicked = [];
  cdp.click = async (_tabId, { ref, frameId, sessionId }) => {
    clicked.push({ ref, frameId, sessionId });
    return { ok: true, detail: 'The result echoes click and 731' };
  };
  const click = { action: 'click', ref: '731', reason: 'The model echoes click and 731' };
  const { result, exposed, bridge } = await runAgent({
    url: LOGIN,
    entries: [
      { name: 'verb', value: 'click' },
      { name: 'number', value: '731' },
      { name: 'frame', value: 'frame-a' },
      { name: 'completion', value: 'done' },
    ],
    actions: [click, { action: 'batch', actions: [click] }, { action: 'done', message: 'Finished click 731' }],
    cdpOverride: cdp,
  });
  const target = { ref: '731', frameId: 'frame-a', sessionId: 'session-a' };
  assert.deepEqual(clicked, [target, target]);
  assert.equal(result.success, true);
  assert.equal(result.message, 'Finished {{secret:verb}} {{secret:number}}');
  assert.match(bridge.serialized.join('\n'), /The page echoes \{\{secret:verb\}\} and \{\{secret:number\}\}/);
  assert.match(exposed, /The result echoes \{\{secret:verb\}\} and \{\{secret:number\}\}/);
  assert.match(exposed, /The model echoes \{\{secret:verb\}\} and \{\{secret:number\}\}/);
});

test('an error from a page action that echoes a literal is redacted before it reaches logs or history', async () => {
  const tab = { id: 1, windowId: 1, url: LOGIN, title: 'Login' };
  const page = createPage(tab);
  page.cdp.type = async () => {
    throw new Error(`page rejected ${SECRET}`);
  };
  const { exposed } = await runAgent({
    url: LOGIN,
    entries: PW_ON_LOGIN,
    actions: [
      { action: 'type', ref: 2, text: '{{secret:pw}}' },
      { action: 'done', message: 'stopped' },
    ],
    cdpOverride: page.cdp,
  });
  assertNoLeak(exposed, [SECRET]);
});

test('Korean secret names resolve like any other name', () => {
  const vault = createSecretVault([{ name: '비밀번호', value: SECRET, domains: [] }]);
  assert.equal(vault.resolve('{{secret:비밀번호}}', 'https://anything.example.org/'), SECRET);
  assert.equal(vault.redact(SECRET), '{{secret:비밀번호}}');
});

test('history and exports mask original and displayed input values without changing unmasked history', () => {
  const pairs = [
    ['type', 'type [Ref 2]', 'sample  street'],
    ['form_input', 'form_input [Ref 2]', 'sample\npostal'],
    ['dialog', 'dialog', 'sample  answer\nline'],
  ];
  const steps = [];
  const loop = new AgentLoop({ onStepLog: (entry) => steps.push(entry) });
  for (const [action, prefix, text] of pairs) {
    const ref = action === 'dialog' ? undefined : 2;
    const display = text.replace(/\s+/g, ' ');
    loop.recordSuccess({ url: LOGIN }, { action, ref, text }, `Used ${text}; displayed ${display}`);
    assert.equal(steps.at(-1).action, `${prefix} "${display}"`);
  }

  const raw = buildTurnRecord({ steps, maskInputs: false });
  const masked = buildTurnRecord({ steps, maskInputs: true });
  const markdown = formatHistoryExport([{ turns: [masked] }], 'markdown');
  const json = formatHistoryExport([{ turns: [masked] }], 'json');
  for (const [index, [, prefix, text]] of pairs.entries()) {
    assert.equal(raw.steps[index].action, steps[index].action);
    assert.equal(raw.steps[index].reason, steps[index].reason);
    assert.equal(masked.steps[index].action, `${prefix} "•••"`);
    assert.equal(masked.steps[index].reason, 'Used •••; displayed •••');
    assert.ok(!Object.hasOwn(raw.steps[index], 'inputValue'));
    for (const output of [JSON.stringify(masked), json, markdown]) {
      const display = text.replace(/\s+/g, ' ');
      assert.ok(!output.includes(display));
      assert.ok(!output.includes(text));
      assert.ok(!output.includes(JSON.stringify(text).slice(1, -1)));
    }
  }
});

test('registered whitespace-rich inputs stay redacted with either history masking setting', () => {
  const text = 'registered  secret\nvalue';
  const steps = [];
  const loop = new AgentLoop({ onStepLog: (entry) => steps.push(entry) });
  loop.secretVault = createSecretVault([{ name: 'pw', value: text }]);
  loop.recordSuccess({ url: LOGIN }, { action: 'type', ref: 2, text }, `Used ${text}`);

  for (const maskInputs of [true, false]) {
    const record = buildTurnRecord({ steps, maskInputs });
    assert.equal(record.steps[0].action, 'type [Ref 2] "{{secret:pw}}"');
    assert.equal(record.steps[0].reason, 'Used {{secret:pw}}');
  }
});

test('persisted history retains opaque references with input masking enabled', () => {
  const turn = buildTurnRecord({
    goal: 'Log in with {{secret:pw}}',
    result: 'Used {{secret:pw}}',
    maskInputs: true,
    steps: [{ step: 1, action: 'type [Ref 2] "{{secret:pw}}"', reason: 'Used {{secret:pw}}' }],
  });
  assert.equal(turn.steps[0].action, 'type [Ref 2] "{{secret:pw}}"');
  assert.equal(turn.steps[0].reason, 'Used {{secret:pw}}');
});

test('save_pdf is refused while a secret value is registered and runs once none is', async () => {
  const saved = [];
  const loop = new AgentLoop({
    cdpController: {
      savePdf: async (tabId) => {
        saved.push(tabId);
        return { ok: true, filename: 'page.pdf' };
      },
    },
  });
  loop.secretVault = createSecretVault(PW_ON_LOGIN);
  assert.deepEqual(await loop.dispatchAction({ action: 'save_pdf' }, null), {
    ok: false, reason: 'secret_values_registered', downloadState: 'failed',
  });
  assert.deepEqual(saved, []);
  loop.secretVault = createSecretVault([]);
  assert.deepEqual(await loop.dispatchAction({ action: 'save_pdf' }, null), { ok: true, filename: 'page.pdf' });
  assert.equal(saved.length, 1);
});

test('javascript is refused while a secret value is registered and runs once none is', async () => {
  const scripts = [];
  const loop = new AgentLoop({
    cdpController: {
      runPageScript: async (tabId, params) => {
        scripts.push(params.code);
        return { ok: true, detail: '' };
      },
    },
  });
  loop.secretVault = createSecretVault(PW_ON_LOGIN);
  assert.deepEqual(await loop.dispatchAction({ action: 'javascript', code: '1' }, null), { ok: false, reason: 'secret_values_registered' });
  assert.deepEqual(scripts, []);
  loop.secretVault = createSecretVault([]);
  await loop.dispatchAction({ action: 'javascript', code: '1' }, null);
  assert.deepEqual(scripts, ['1']);
});

test('a secret registered while the run is active is redacted from the next step and turns off screen sharing', async () => {
  const tab = { id: 1, windowId: 1, url: LOGIN, title: 'Login' };
  const previousChrome = globalThis.chrome;
  let stored = [];
  globalThis.chrome = { tabs: { get: async () => tab, query: async () => [tab] }, storage: { local: { get: async () => ({ secretValues: stored }) } } };
  try {
    const page = createPage(tab, { visibleText: `Your password is ${SECRET}` });
    const bridge = scriptedBridge([{ action: 'click', ref: 1 }, { action: 'done', message: 'finished' }]);
    const queryAction = bridge.queryAction;
    bridge.queryAction = async (query) => {
      const response = await queryAction(query);
      stored = PW_ON_LOGIN;
      return response;
    };
    const loop = new AgentLoop({ cdpController: page.cdp });
    const result = await loop.start({ goal: 'Sign in', targetTabId: tab.id, bridgeClient: bridge, vision: true, screenToModel: true, maxSteps: 6 });
    assert.equal(result.success, true);
    assert.ok(bridge.serialized[0].includes(SECRET));
    assert.equal(bridge.serialized[1].includes(SECRET), false);
    assert.ok(bridge.serialized[1].includes('{{secret:pw}}'));
    assert.equal(loop.vision, false);
    assert.equal(loop.screenToModel, false);
  } finally {
    globalThis.chrome = previousChrome;
  }
});

test('vision, panel capture and model screen frames stay off for the whole run once a secret is registered', async () => {
  const tab = { id: 1, windowId: 1, url: LOGIN, title: 'Login' };
  const previousChrome = globalThis.chrome;
  globalThis.chrome = { tabs: { get: async () => tab, query: async () => [tab] }, storage: { local: { get: async () => ({ secretValues: PW_ON_LOGIN }) } } };
  try {
    const page = createPage(tab);
    const captures = [];
    page.cdp.capturePanelShot = async () => {
      captures.push('panel');
      return { data: 'x' };
    };
    const bridge = scriptedBridge([{ action: 'done', message: 'ok' }]);
    const loop = new AgentLoop({ cdpController: page.cdp });
    await loop.start({ goal: 'Sign in', targetTabId: tab.id, bridgeClient: bridge, vision: true, screenToModel: true, maxSteps: 3 });
    assert.equal(loop.vision, false);
    assert.equal(loop.screenToModel, false);
    assert.deepEqual(captures, []);
  } finally {
    globalThis.chrome = previousChrome;
  }
});

test('Korean domains are normalized to punycode and accepted as an exact host', () => {
  const [host] = parseSecretDomains('한글.kr');
  assert.equal(host, new URL('https://한글.kr').hostname);
  assert.equal(normalizeSecretValues([{ name: 'pw', value: SECRET, domains: [host] }]).length, 1);
  assert.throws(() => parseSecretDomains('https://example.com/path'));
});

test('parseSecretDomains rejects backslashes in IDN and ASCII domains', () => {
  for (const domain of ['예시.kr\\evil.com', 'evil.com\\예시.kr', 'example.com\\evil.com']) {
    assert.throws(() => parseSecretDomains(domain), (err) => err instanceof Error && err.message.includes(domain));
  }
});

test('saving without an allowed domain asks for a second confirmation before registering', async () => {
  const stored = {};
  const previousChrome = globalThis.chrome;
  const previousDocument = globalThis.document;
  globalThis.chrome = { storage: { local: { set: async (values) => Object.assign(stored, values), get: async () => stored } } };
  globalThis.document = { createElement: () => ({ classList: { add() {}, remove() {}, toggle() {} }, append() {}, appendChild() {}, setAttribute() {} }) };
  try {
    const classList = { toggle() {}, add() {}, remove() {} };
    const field = (value = '') => ({ value, appendChild() {}, placeholder: '', textContent: '', classList, focus() {}, addEventListener(type, handler) { this[type] = handler; }, replaceChildren() {} });
    const elements = { list: field(), nameInput: field('pw'), valueInput: field(SECRET), domainsInput: field(''), error: field(), saveButton: field(), cancelButton: field() };
    const changes = [];
    createSecretSettings({ elements, onChange: (entries) => changes.push(entries) });
    elements.nameInput.value = 'pw';
    elements.valueInput.value = SECRET;
    await elements.saveButton.onclick();
    assert.equal(stored.secretValues, undefined);
    assert.match(elements.error.textContent, /허용 도메인/);
    await elements.saveButton.onclick();
    assert.equal(stored.secretValues.length, 1);

    elements.nameInput.value = 'other';
    elements.valueInput.value = OTHER;
    await elements.saveButton.onclick();
    assert.equal(stored.secretValues.length, 1);
    elements.domainsInput.value = 'login.example.com';
    elements.domainsInput.input();
    await elements.saveButton.onclick();
    assert.equal(stored.secretValues.length, 2);
    assert.deepEqual(stored.secretValues[1].domains, ['login.example.com']);
  } finally {
    globalThis.chrome = previousChrome;
    globalThis.document = previousDocument;
  }
});

for (const separatePanels of [false, true]) {
  test(`overlapping secret saves retain both names ${separatePanels ? 'across panels' : 'in one panel'}`, async () => {
    const previousChrome = globalThis.chrome;
    const previousDocument = globalThis.document;
    const stored = {};
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    let writes = 0;
    globalThis.chrome = { storage: { local: {
      get: async () => structuredClone(stored),
      set: async (values) => {
        if (++writes === 1) {
          started.resolve();
          await release.promise;
        }
        Object.assign(stored, structuredClone(values));
      },
    } } };
    const field = () => ({
      value: '', classList: { add() {}, remove() {}, toggle() {} },
      append() {}, appendChild() {}, setAttribute() {}, focus() {},
      addEventListener() {}, replaceChildren() {},
    });
    globalThis.document = { createElement: field };
    const panel = () => {
      const elements = Object.fromEntries(['list', 'nameInput', 'valueInput', 'domainsInput', 'error', 'saveButton', 'cancelButton'].map((key) => [key, field()]));
      createSecretSettings({ elements, onChange() {} });
      return elements;
    };
    const save = (elements, name, value) => {
      elements.nameInput.value = name;
      elements.valueInput.value = value;
      elements.domainsInput.value = 'example.com';
      return elements.saveButton.onclick();
    };
    try {
      const firstPanel = panel();
      const secondPanel = separatePanels ? panel() : firstPanel;
      const first = save(firstPanel, 'alpha', SECRET);
      await started.promise;
      const second = save(secondPanel, 'bravo', OTHER);
      release.resolve();
      await Promise.all([first, second]);
      assert.deepEqual(stored.secretValues, [
        { name: 'alpha', value: SECRET, domains: ['example.com'] },
        { name: 'bravo', value: OTHER, domains: ['example.com'] },
      ]);
      assert.equal(firstPanel.error.textContent, '');
      assert.equal(secondPanel.error.textContent, '');
    } finally {
      release.resolve();
      globalThis.chrome = previousChrome;
      globalThis.document = previousDocument;
    }
  });
}

for (const typedValue of ['', OTHER]) {
  test(`saving a deleted edit target does not recreate it with ${typedValue ? 'a replacement' : 'an unchanged'} value`, async () => {
    const previousChrome = globalThis.chrome;
    const previousDocument = globalThis.document;
    const stored = { secretValues: [{ name: 'alpha', value: SECRET, domains: ['example.com'] }] };
    let writes = 0;
    globalThis.chrome = { storage: { local: {
      get: async () => structuredClone(stored),
      set: async (values) => {
        writes++;
        Object.assign(stored, structuredClone(values));
      },
    } } };
    const field = () => ({
      value: '', children: [], classList: { add() {}, remove() {}, toggle() {} },
      append(...nodes) { this.children.push(...nodes); },
      appendChild(node) { this.children.push(node); },
      replaceChildren() { this.children = []; },
      setAttribute() {}, focus() {}, addEventListener() {},
    });
    globalThis.document = { createElement: field };
    const panel = () => {
      const elements = Object.fromEntries(['list', 'nameInput', 'valueInput', 'domainsInput', 'error', 'saveButton', 'cancelButton'].map((key) => [key, field()]));
      return { elements, settings: createSecretSettings({ elements, onChange() {} }) };
    };
    try {
      const editing = panel();
      const deleting = panel();
      await editing.settings.load();
      await deleting.settings.load();
      editing.elements.list.children[0].children[1].onclick();
      await deleting.elements.list.children[0].children[2].onclick();
      editing.elements.valueInput.value = typedValue;
      await editing.elements.saveButton.onclick();
      assert.deepEqual(stored.secretValues, []);
      assert.equal(writes, 1);
      assert.match(editing.elements.error.textContent, /수정할 비밀 값이 삭제/);
      assert.equal(editing.elements.nameInput.value, 'alpha');
      assert.equal(editing.elements.valueInput.value, typedValue);
    } finally {
      globalThis.chrome = previousChrome;
      globalThis.document = previousDocument;
    }
  });
}

test('invalid numeric hosts are rejected at input and dropped by the normalizer', () => {
  for (const domain of ['10.0.0.256', 'intranet.123', '1.2.3.4.5']) {
    assert.throws(() => parseSecretDomains(domain), undefined, domain);
    assert.deepEqual(normalizeSecretValues([{ name: 'pw', value: SECRET, domains: [domain] }]), [], domain);
  }
  assert.deepEqual(parseSecretDomains('192.168.1.30'), ['192.168.1.30']);
  assert.equal(normalizeSecretValues([{ name: 'pw', value: SECRET, domains: ['192.168.1.30'] }]).length, 1);
});

function secretSettingsHarness(initial) {
  const stored = structuredClone(initial);
  let onWrite;
  const previousChrome = globalThis.chrome;
  const previousDocument = globalThis.document;
  const listeners = [];
  globalThis.chrome = { storage: { onChanged: { addListener: (listener) => listeners.push(listener) }, local: {
    get: async () => structuredClone(stored),
    set: async (values) => {
      Object.assign(stored, structuredClone(values));
      return onWrite?.();
    },
  } } };
  const field = () => ({
    value: '', children: [], classList: { add() {}, remove() {}, toggle() {} },
    append(...nodes) { this.children.push(...nodes); },
    appendChild(node) { this.children.push(node); },
    replaceChildren() { this.children = []; },
    setAttribute() {}, focus() {}, addEventListener() {},
  });
  globalThis.document = { createElement: field };
  const panel = () => {
    const elements = Object.fromEntries(['list', 'nameInput', 'valueInput', 'domainsInput', 'error', 'saveButton', 'cancelButton'].map((key) => [key, field()]));
    return { elements, settings: createSecretSettings({ elements, onChange() {} }) };
  };
  const restore = () => {
    globalThis.chrome = previousChrome;
    globalThis.document = previousDocument;
  };
  return {
    ...panel(), stored, restore, panel,
    pauseWrites: (callback) => { onWrite = callback; },
    notify: () => {
      for (const listener of listeners) listener({ secretValues: { newValue: structuredClone(stored.secretValues) } }, 'local');
    },
  };
}

for (const notifyBeforeSave of [true, false]) {
  test(`a stale secret edit keeps narrower domains ${notifyBeforeSave ? 'after a storage notification' : 'while saves overlap'}`, async () => {
    const harness = secretSettingsHarness({ secretValues: [{ name: 'alpha', value: SECRET, domains: ['login.example.com', 'example.com'] }] });
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    try {
      const { elements, settings, stored } = harness;
      const other = harness.panel();
      await Promise.all([settings.load(), other.settings.load()]);
      elements.list.children[0].children[1].onclick();
      other.elements.list.children[0].children[1].onclick();
      elements.nameInput.value = 'renamed';
      elements.valueInput.value = OTHER;
      other.elements.domainsInput.value = 'login.example.com';
      if (notifyBeforeSave) {
        await other.elements.saveButton.onclick();
        harness.notify();
      } else {
        harness.pauseWrites(() => {
          started.resolve();
          return release.promise;
        });
        const narrowing = other.elements.saveButton.onclick();
        await started.promise;
        const stale = elements.saveButton.onclick();
        release.resolve();
        await Promise.all([narrowing, stale]);
      }
      assert.deepEqual(stored.secretValues, [{ name: 'alpha', value: SECRET, domains: ['login.example.com'] }]);
      assert.equal(elements.domainsInput.value, 'login.example.com');
      assert.match(elements.error.textContent, /최신 도메인/);
      assert.equal(elements.nameInput.value, 'renamed');
      assert.equal(elements.valueInput.value, OTHER);
      await elements.saveButton.onclick();
      assert.deepEqual(stored.secretValues, [{ name: 'renamed', value: OTHER, domains: ['login.example.com'] }]);
    } finally {
      release.resolve();
      harness.restore();
    }
  });
}

test('settings refuse to save a value containing a reference and keep the form filled', async () => {
  const harness = secretSettingsHarness({});
  try {
    const { elements, stored } = harness;
    elements.nameInput.value = 'pw';
    elements.domainsInput.value = 'login.example.com';
    for (const value of ['{{secret:pw}}', 'prefix {{secret:other}} suffix']) {
      elements.valueInput.value = value;
      await elements.saveButton.onclick();
      assert.equal(stored.secretValues, undefined);
      assert.match(elements.error.textContent, /원문과 구분할 수 없어/);
      assert.equal(elements.valueInput.value, value);
    }
  } finally {
    harness.restore();
  }
});

test('editing an existing reference-containing value allows metadata changes but rejects a reference-containing replacement', async () => {
  const entry = { name: 'legacy', value: 'prefix {{secret:other}} suffix', domains: ['example.com'] };
  const harness = secretSettingsHarness({ secretValues: [entry] });
  try {
    const { elements, settings, stored } = harness;
    await settings.load();
    elements.list.children[0].children[1].onclick();
    elements.nameInput.value = 'renamed';
    elements.domainsInput.value = 'login.example.com';
    elements.valueInput.value = '{{secret:replacement}}';
    await elements.saveButton.onclick();
    assert.deepEqual(stored.secretValues, [entry]);
    assert.match(elements.error.textContent, /원문과 구분할 수 없어/);

    elements.valueInput.value = '';
    await elements.saveButton.onclick();
    assert.deepEqual(stored.secretValues, [{ name: 'renamed', value: entry.value, domains: ['login.example.com'] }]);
    assert.equal(elements.error.textContent, '');
  } finally {
    harness.restore();
  }
});

test('a save with an invalid domain is refused and the typed form stays filled', async () => {
  const harness = secretSettingsHarness({});
  try {
    const { elements } = harness;
    elements.nameInput.value = 'pw';
    elements.valueInput.value = SECRET;
    elements.domainsInput.value = '10.0.0.256';
    await elements.saveButton.onclick();
    assert.equal(harness.stored.secretValues, undefined);
    assert.notEqual(elements.error.textContent, '');
    assert.equal(elements.nameInput.value, 'pw');
    assert.equal(elements.valueInput.value, SECRET);
  } finally {
    harness.restore();
  }
});

test('editing an existing entry to an invalid domain keeps the stored entry', async () => {
  const harness = secretSettingsHarness({ secretValues: [{ name: 'alpha', value: SECRET, domains: ['example.com'] }] });
  try {
    const { elements, settings } = harness;
    await settings.load();
    elements.list.children[0].children[1].onclick();
    elements.domainsInput.value = '192.168.1.300';
    await elements.saveButton.onclick();
    assert.deepEqual(harness.stored.secretValues, [{ name: 'alpha', value: SECRET, domains: ['example.com'] }]);
    assert.notEqual(elements.error.textContent, '');
  } finally {
    harness.restore();
  }
});

test('a save keeps stored entries that the loader hides so they are not erased', async () => {
  const unreadable = { name: 'legacy', value: OTHER, domains: ['10.0.0.256'] };
  const harness = secretSettingsHarness({ secretValues: [unreadable] });
  try {
    const { elements } = harness;
    elements.nameInput.value = 'fresh';
    elements.valueInput.value = SECRET;
    elements.domainsInput.value = 'example.com';
    await elements.saveButton.onclick();
    assert.deepEqual(harness.stored.secretValues, [
      { name: 'fresh', value: SECRET, domains: ['example.com'] },
      unreadable,
    ]);
  } finally {
    harness.restore();
  }
});

test('readDomSnapshot passes stored secrets only to frames allowed by secret domains', async () => {
  const controller = new CdpController();
  controller.secretVault = createSecretVault([
    { name: 'pw', value: SECRET, domains: ['login.example.com'] },
    { name: 'pin', value: OTHER, domains: [] },
  ]);
  const evaluated = [];
  let currentUrl = 'https://login.example.com/app';
  controller.discoverCustomRoles = async () => ({ matches: [], signature: '' });
  controller.evaluate = async (_target, expression) => {
    if (expression === 'location.href') return currentUrl;
    evaluated.push(expression);
    return { interactiveElements: [] };
  };
  const scoped = { target: { tabId: 1 }, contextId: 7 };
  await controller.resolveSecretInput(scoped, { text: '{{secret:pw}}' });
  const pinScoped = { target: { tabId: 1 }, contextId: 8 };
  await controller.resolveSecretInput(pinScoped, { text: '{{secret:pin}}' });
  const stored = new Map();
  controller.storedSecretsByTab.set(1, stored);
  controller.rememberStoredSecrets(stored, 'm1', [SECRET], { tag: 'input', id: 'pw' }, scoped.secretDomains, scoped.secretEntryHost);
  controller.rememberStoredSecrets(stored, 'm2', [OTHER], { tag: 'input', id: 'pin' }, pinScoped.secretDomains, pinScoped.secretEntryHost);
  currentUrl = 'https://other.example.com/frame';

  await controller.readDomSnapshot({ target: { tabId: 1 }, contextId: 1 }, { frameUrl: 'https://login.example.com/app' });
  assert.equal(evaluated[0].includes(SECRET), true);
  assert.equal(evaluated[0].includes(OTHER), true);

  await controller.readDomSnapshot({ target: { tabId: 1 }, contextId: 2 }, { frameUrl: 'https://login.example.com/subframe' });
  assert.equal(evaluated[1].includes(SECRET), true);
  assert.equal(evaluated[1].includes(OTHER), true);

  await controller.readDomSnapshot({ target: { tabId: 1 }, contextId: 3 }, { frameUrl: 'https://other.example.com/frame' });
  assert.equal(evaluated[2].includes(SECRET), false);
  assert.equal(evaluated[2].includes(OTHER), false);

  await controller.readDomSnapshot({ target: { tabId: 1 }, contextId: 4 }, { frameUrl: 'about:blank' });
  assert.equal(evaluated[3].includes(SECRET), false);
  assert.equal(evaluated[3].includes(OTHER), false);

  await controller.readDomSnapshot({ target: { tabId: 1 }, contextId: 5 }, {});
  assert.equal(evaluated[4].includes(SECRET), false);
  assert.equal(evaluated[4].includes(OTHER), false);
});

test('storedSecretsByTab clears on top-level Page.frameNavigated and stays on child frame navigation', async () => {
  const previousChrome = globalThis.chrome;
  const listeners = [];
  globalThis.chrome = {
    debugger: {
      attach: (_target, _version, cb) => { cb?.(); return Promise.resolve(); },
      detach: (_target, cb) => { cb?.(); return Promise.resolve(); },
      sendCommand: (_target, _method, _params, cb) => { cb?.({}); return Promise.resolve({}); },
      onEvent: { addListener: (fn) => listeners.push(fn), removeListener: () => {} },
      onDetach: { addListener: () => {}, removeListener: () => {} },
    },
  };
  try {
    const controller = new CdpController();
    await controller.beginSession(1);
    const stored = new Map();
    controller.storedSecretsByTab.set(1, stored);
    controller.rememberStoredSecrets(stored, 'm1', [SECRET], null, ['login.example.com']);
    assert.equal(controller.storedSecretValuesForTab(1, LOGIN).length, 1);

    listeners[0]({ tabId: 1 }, 'Page.frameNavigated', { frame: { id: 'child', parentId: 'main', loaderId: 'l1' } });
    assert.equal(controller.storedSecretValuesForTab(1, LOGIN).length, 1);

    listeners[0]({ tabId: 1 }, 'Page.frameNavigated', { frame: { id: 'main', loaderId: 'l2' } });
    assert.equal(controller.storedSecretValuesForTab(1, LOGIN).length, 0);
  } finally {
    globalThis.chrome = previousChrome;
  }
});

test('storedSecretsByTab keeps secrets on same-origin top-level Page.frameNavigated and clears on cross-origin', async () => {
  const previousChrome = globalThis.chrome;
  const listeners = [];
  globalThis.chrome = {
    debugger: {
      attach: (_target, _version, cb) => { cb?.(); return Promise.resolve(); },
      detach: (_target, cb) => { cb?.(); return Promise.resolve(); },
      sendCommand: (_target, _method, _params, cb) => { cb?.({}); return Promise.resolve({}); },
      onEvent: { addListener: (fn) => listeners.push(fn), removeListener: () => {} },
      onDetach: { addListener: () => {}, removeListener: () => {} },
    },
  };
  try {
    const controller = new CdpController();
    await controller.beginSession(1);
    const stored = new Map();
    controller.storedSecretsByTab.set(1, stored);
    controller.rememberStoredSecrets(stored, 'm1', [SECRET], { tag: 'input', id: 'pw' }, ['login.example.com'], 'login.example.com', 'https://login.example.com');

    listeners[0]({ tabId: 1 }, 'Page.frameNavigated', { frame: { id: 'main', loaderId: 'l2', url: 'https://login.example.com/retry?err=1' } });
    assert.equal(controller.storedSecretValuesForTab(1, 'https://login.example.com/retry?err=1').length, 1);
    assert.equal(controller.storedSecretValuesForTab(1, 'https://other.example.com/frame').length, 0);

    listeners[0]({ tabId: 1 }, 'Page.frameNavigated', { frame: { id: 'main', loaderId: 'l3', url: 'https://login.example.com:443/retry-2' } });
    assert.equal(controller.storedSecretValuesForTab(1, LOGIN).length, 1);

    for (const crossOriginUrl of [
      'https://login.example.com:8443/retry',
      'http://login.example.com/retry',
      'https://other.example.com/retry',
    ]) {
      const resetStored = new Map();
      controller.storedSecretsByTab.set(1, resetStored);
      controller.rememberStoredSecrets(resetStored, 'm1', [SECRET], { tag: 'input', id: 'pw' }, ['login.example.com'], 'login.example.com', 'https://login.example.com');
      listeners[0]({ tabId: 1 }, 'Page.frameNavigated', { frame: { id: 'main', loaderId: 'l4', url: crossOriginUrl } });
      assert.equal(controller.storedSecretsByTab.has(1), false, `expected clear on ${crossOriginUrl}`);
      assert.equal(controller.storedSecretValuesForTab(1, LOGIN).length, 0);
    }
  } finally {
    globalThis.chrome = previousChrome;
  }
});

test('rememberStoredSecrets keeps domain and entryHost scope per secret value on the same marker', () => {
  const controller = new CdpController();
  const stored = new Map();
  controller.storedSecretsByTab.set(1, stored);
  controller.rememberStoredSecrets(stored, 'm1', ['pw-secret-1'], { tag: 'input', id: 'pw' }, ['a.example'], 'a.example');
  controller.rememberStoredSecrets(stored, 'm1', ['pw-secret-2'], { tag: 'input', id: 'pw' }, ['c.example'], 'c.example');
  controller.rememberStoredSecrets(stored, 'm1', ['pw-secret-3'], { tag: 'input', id: 'pw' }, [], 'd.example');

  assert.deepEqual(
    controller.storedSecretValuesForTab(1, 'https://a.example/login').map((entry) => entry.value),
    ['pw-secret-1'],
  );
  assert.deepEqual(
    controller.storedSecretValuesForTab(1, 'https://c.example/login').map((entry) => entry.value),
    ['pw-secret-2'],
  );
  assert.deepEqual(
    controller.storedSecretValuesForTab(1, 'https://d.example/login').map((entry) => entry.value),
    ['pw-secret-3'],
  );
  assert.deepEqual(controller.storedSecretValuesForTab(1, 'https://other.example/login'), []);
});

test('storedSecretsByTab clears when a tab is closed via chrome.tabs.onRemoved', async () => {
  const previousChrome = globalThis.chrome;
  const removedListeners = [];
  globalThis.chrome = {
    debugger: {
      attach: (_target, _version, cb) => { cb?.(); return Promise.resolve(); },
      detach: (_target, cb) => { cb?.(); return Promise.resolve(); },
      sendCommand: (_target, _method, _params, cb) => { cb?.({}); return Promise.resolve({}); },
      onEvent: { addListener: () => {}, removeListener: () => {} },
      onDetach: { addListener: () => {}, removeListener: () => {} },
    },
    tabs: {
      onCreated: { addListener: () => {}, removeListener: () => {} },
      onRemoved: { addListener: (fn) => removedListeners.push(fn), removeListener: () => {} },
    },
  };
  try {
    const controller = new CdpController();
    await controller.beginSession(1);
    const storedTab1 = new Map();
    controller.storedSecretsByTab.set(1, storedTab1);
    controller.rememberStoredSecrets(storedTab1, 'm1', [SECRET], null, ['login.example.com']);
    const storedTab2 = new Map();
    controller.storedSecretsByTab.set(2, storedTab2);
    controller.rememberStoredSecrets(storedTab2, 'm2', [OTHER], null, ['login.example.com']);

    assert.equal(controller.storedSecretValuesForTab(1, LOGIN).length, 1);
    assert.equal(controller.storedSecretValuesForTab(2, LOGIN).length, 1);

    removedListeners[0](1);
    assert.equal(controller.storedSecretsByTab.has(1), false);
    assert.equal(controller.storedSecretValuesForTab(1, LOGIN).length, 0);
    assert.equal(controller.storedSecretsByTab.has(2), true);
    assert.equal(controller.storedSecretValuesForTab(2, LOGIN).length, 1);
  } finally {
    globalThis.chrome = previousChrome;
  }
});

function createObservationHarness({ failIsolatedWorld = false, childSession = false, loseContextThenFallback = false, frameUrl = LOGIN, topUrl = frameUrl, echoedText = '', findText = '', findFieldValue = false, snapshotInteractiveElements = null } = {}) {
  const controller = new CdpController();
  const stored = new Map();
  controller.storedSecretsByTab.set(1, stored);
  controller.rememberStoredSecrets(stored, 'm1', [SECRET], { tag: 'input', id: 'pw' }, ['login.example.com'], 'login.example.com');
  controller.withSession = async (_tabId, fn) => fn({ tabId: 1 });
  if (childSession) {
    controller.childSessions = new Map([
      ['child-1', { sessionId: 'child-1', type: 'iframe', url: frameUrl }],
    ]);
  }
  let worldAttempts = 0;
  controller.sendCommand = async (target, method) => {
    if (method === 'Page.getFrameTree') {
      if (target.sessionId) {
        return { frameTree: { frame: { id: 'child-frame', parentId: 'main-frame', url: frameUrl }, childFrames: [] } };
      }
      return { frameTree: { frame: { id: 'main-frame', url: topUrl }, childFrames: [] } };
    }
    if (method === 'Page.createIsolatedWorld') {
      worldAttempts += 1;
      if (failIsolatedWorld || (loseContextThenFallback && worldAttempts > 1)) {
        throw new Error('isolated world creation failed');
      }
      return { executionContextId: 7 };
    }
    return {};
  };
  const evaluations = [];
  let evalCount = 0;
  const masked = `(filled, ${SECRET.length} chars)`;
  controller.evaluate = async (target, expression, options = {}) => {
    evaluations.push({ target, expression, contextId: options.contextId });
    const url = target.sessionId ? frameUrl : topUrl;
    const echo = echoedText && (!childSession || target.sessionId) ? echoedText : '';
    if (expression === 'location.href') return url;
    if (expression.includes('buildSiteToolScript') || expression.includes('no_site_tools')) {
      return { ok: false, reason: 'no_site_tools' };
    }
    if (expression.includes('roleCandidateCount')) {
      return { url, fingerprint: 'fp-1', needsExternalFrames: false, roleCandidateCount: 0 };
    }
    if (loseContextThenFallback && evalCount++ === 0 && options.contextId === 7 && (expression.includes('composePageText') || expression.includes('findMatch') || expression.includes('needle') || expression.includes('interactiveElements') || expression.length > 500)) {
      const err = new Error('Cannot find context with specified id');
      throw err;
    }
    const hasSecretInScript = expression.includes(SECRET);
    if (expression.includes('interactiveElements')) {
      const shown = hasSecretInScript ? masked : SECRET;
      return {
        url,
        title: `Login ${shown}`,
        visibleText: echo || `hi ${shown}`,
        interactiveElements: snapshotInteractiveElements ?? [{ ref: 1, tag: 'input', type: 'text', text: shown, value: shown, ariaLabel: `Code ${shown}` }],
      };
    }
    if (expression.includes('__agy_find') || expression.includes('listed')) {
      if (childSession && !target.sessionId) return { ok: false, reason: 'not_found' };
      if (findText) return { ok: true, text: findText, listed: true, ...(findFieldValue ? { fieldValue: true } : {}) };
      return { ok: true, text: `Field ${hasSecretInScript ? masked : SECRET}`, listed: true };
    }
    if (expression.includes('const TABLE_SELECTOR')) {
      if (!echo) return { ok: false, reason: 'no_table' };
      return { ok: true, source: 'page', table: { headers: [echo], rows: [[echo]] }, paging: { offset: 0, total: 1, digest: 'aaaaaaaa' } };
    }
    return { ok: true, source: 'body', text: echo || `Login text ${hasSecretInScript ? masked : SECRET}` };
  };
  return { controller, evaluations };
}

test('observation paths do not pass storedSecretValues into main-world fallback when isolated world creation fails', async () => {
  const { controller, evaluations } = createObservationHarness({ failIsolatedWorld: true });
  const masked = `(filled, ${SECRET.length} chars)`;

  const snapshot = await controller.takeSnapshot(1);
  assert.equal(snapshot.url, LOGIN);
  assert.equal(snapshot.title.includes(SECRET), false);
  assert.equal(snapshot.title.includes(masked), true);
  assert.equal(snapshot.visibleText.includes(SECRET), false);
  assert.equal(snapshot.visibleText.includes(masked), true);
  assert.equal(snapshot.interactiveElements[0].value, masked);
  assert.equal(snapshot.interactiveElements[0].text, masked);
  assert.equal(snapshot.interactiveElements[0].ariaLabel, `Code ${masked}`);

  const read = await controller.readText(1, {});
  assert.equal(read.ok, true);
  assert.equal(read.detail.includes(SECRET), false);
  assert.equal(read.detail.includes(masked), true);

  const found = await controller.find(1, { query: 'Field' });
  assert.equal(found.ok, true);
  assert.equal(found.detail.includes(SECRET), false);
  assert.equal(found.detail.includes(masked), true);

  assert.equal(evaluations.some((entry) => entry.contextId !== undefined), false);
  for (const entry of evaluations) {
    assert.equal(entry.expression.includes(SECRET), false, 'secret plaintext leaked into main-world evaluation');
  }
});

test('observation paths pass storedSecretValues when isolated world creation succeeds', async () => {
  const { controller, evaluations } = createObservationHarness({ failIsolatedWorld: false });

  await controller.takeSnapshot(1);
  await controller.readText(1, {});
  await controller.find(1, { query: 'Field' });

  const isolatedWithSecret = evaluations.filter((entry) => entry.contextId === 7 && entry.expression.includes(SECRET));
  assert.equal(isolatedWithSecret.length >= 3, true);
  const mainWorldWithSecret = evaluations.filter((entry) => entry.contextId == null && entry.expression.includes(SECRET));
  assert.equal(mainWorldWithSecret.length, 0);
});

test('child-session observation paths without an isolated world contextId do not receive storedSecretValues and scrub output', async () => {
  const { controller, evaluations } = createObservationHarness({ failIsolatedWorld: false, childSession: true });
  const masked = `(filled, ${SECRET.length} chars)`;

  const snapshot = await controller.takeSnapshot(1);
  assert.equal(snapshot.visibleText.includes(SECRET), false);
  assert.equal(snapshot.visibleText.includes(masked), true);
  assert.equal(snapshot.interactiveElements.some((el) => el.value === SECRET || el.text === SECRET), false);
  assert.equal(snapshot.interactiveElements.some((el) => el.value === masked), true);

  const read = await controller.readText(1, {});
  assert.equal(read.ok, true);
  assert.equal(read.detail.includes(SECRET), false);
  assert.equal(read.detail.includes(masked), true);

  const found = await controller.find(1, { query: 'Field' });
  assert.equal(found.ok, true);
  assert.equal(found.detail.includes(SECRET), false);
  assert.equal(found.detail.includes(masked), true);

  const childSessionEvals = evaluations.filter((entry) => entry.target?.sessionId === 'child-1');
  assert.equal(childSessionEvals.length > 0, true);
  for (const entry of childSessionEvals) {
    assert.equal(entry.contextId, undefined);
    assert.equal(entry.expression.includes(SECRET), false, 'secret plaintext leaked into childSession main-world evaluation');
  }
});

test('evaluateScoped retry falling back to main world does not pass storedSecretValues and scrubs output', async () => {
  const masked = `(filled, ${SECRET.length} chars)`;

  const { controller: readCtl, evaluations: readEvals } = createObservationHarness({ loseContextThenFallback: true });
  const read = await readCtl.readText(1, {});
  assert.equal(read.ok, true);
  assert.equal(read.detail.includes(SECRET), false);
  assert.equal(read.detail.includes(masked), true);
  assert.equal(readEvals.some((entry) => entry.contextId === 7), true);
  assert.equal(readEvals.some((entry) => entry.contextId === undefined && entry.expression !== 'location.href'), true);
  const readMainWorld = readEvals.filter((entry) => entry.contextId == null && entry.expression.includes(SECRET));
  assert.equal(readMainWorld.length, 0);

  const { controller: findCtl, evaluations: findEvals } = createObservationHarness({ loseContextThenFallback: true });
  const found = await findCtl.find(1, { query: 'Field' });
  assert.equal(found.ok, true);
  assert.equal(found.detail.includes(SECRET), false);
  assert.equal(found.detail.includes(masked), true);
  assert.equal(findEvals.some((entry) => entry.contextId === 7), true);
  assert.equal(findEvals.some((entry) => entry.contextId === undefined && entry.expression !== 'location.href'), true);
  const findMainWorld = findEvals.filter((entry) => entry.contextId == null && entry.expression.includes(SECRET));
  assert.equal(findMainWorld.length, 0);
});

test('extension-side fallback scrubbing respects per-value domain scope', async () => {
  const { controller } = createObservationHarness({
    failIsolatedWorld: true,
    frameUrl: 'https://other.example.com/page',
  });

  const snapshot = await controller.takeSnapshot(1);
  assert.equal(snapshot.visibleText.includes(SECRET), true);
});

test('isolated snapshots and ref reads scrub a one-character secret in a replacement input', async () => {
  const { controller } = createObservationHarness();
  controller.rememberStoredSecrets(
    controller.storedSecretsByTab.get(1), 'm2', ['123', '1'], null, ['login.example.com'],
  );
  const marker = '(filled, 1 chars)';
  const input = (type) => ({
    nodeType: 1,
    tagName: 'INPUT',
    type,
    value: '1',
    getAttribute: (name) => ({ type, maxlength: '1' })[name] ?? null,
  });
  const inputs = {
    '[data-agy-ref="1"]': input('text'),
    '[data-agy-ref="2"]': input('password'),
  };
  const evaluate = controller.evaluate;
  controller.evaluate = (target, expression, options) => {
    if (options.contextId && expression.includes('interactiveElements')) {
      return {
        url: LOGIN,
        interactiveElements: [
          { ref: 1, tag: 'input', type: 'text', text: '1', value: '1', context: { kind: 'group', text: 'Step 1: Item 10' } },
          { ref: 2, tag: 'input', type: 'password', text: marker, value: marker, flags: { isPassword: true } },
        ],
      };
    }
    if (options.contextId && expression.includes("source: 'ref ")) {
      return new Function('document', `return ${expression}`)({ querySelector: (selector) => inputs[selector] });
    }
    return evaluate(target, expression, options);
  };

  const { interactiveElements: [replacement, password] } = await controller.takeSnapshot(1);
  assert.equal(replacement.value, '•••');
  assert.equal(replacement.text, '•••');
  assert.equal(replacement.context.text, 'Step •••: Item 10');
  assert.equal(password.value, marker);

  const replacementRead = await controller.readText(1, { ref: '1' });
  assert.match(replacementRead.detail, /\n•••$/);
  assert.equal(replacementRead.download.text, '•••');
  const passwordRead = await controller.readText(1, { ref: '2' });
  assert.equal(passwordRead.download.text, marker);
});

test('read(ref) field-scrubs contenteditable values, including inherited editability', async () => {
  const { controller } = createObservationHarness();
  controller.rememberStoredSecrets(
    controller.storedSecretsByTab.get(1), 'pin', ['123'], null, ['login.example.com'],
  );
  const elements = new Map([
    ['[data-agy-ref="1"]', {
      tagName: 'DIV',
      isContentEditable: true,
      innerText: 'PIN123',
      textContent: 'PIN123',
      getAttribute: (name) => name === 'data-agy-ref' ? '1' : null,
    }],
    ['[data-agy-ref="2"]', {
      tagName: 'SPAN',
      isContentEditable: true,
      innerText: 'PIN123',
      textContent: 'PIN123',
      getAttribute: (name) => name === 'data-agy-ref' ? '2' : null,
    }],
  ]);
  const evaluate = controller.evaluate;
  controller.evaluate = (target, expression, options = {}) => {
    if (options.contextId && expression.includes("source: 'ref ")) {
      return new Function('document', `return ${expression}`)({
        querySelector: (selector) => elements.get(selector) || null,
      });
    }
    return evaluate(target, expression, options);
  };

  for (const ref of ['1', '2']) {
    const read = await controller.readText(1, { ref });
    assert.equal(read.ok, true);
    assert.equal(read.download.text, 'PIN(filled, 3 chars)');
    assert.equal(read.detail.includes('PIN123'), false);
  }
});

test('extractTable masks plaintext credentials in returned headers and cells', async () => {
  const secrets = [
    'abcdefghijklmnopqrstuvwx',
    'sk-example0123456789abcd',
    'eyJheader0123456.eyJpayload012345.signature1234567',
    '4111 1111 1111 1111',
  ];
  const echoedText = `Keep Bearer ${secrets[0]} | ${secrets.slice(1).join(' | ')}`;
  const { controller } = createObservationHarness({ failIsolatedWorld: true, echoedText });
  controller.storedSecretsByTab.clear();

  const table = await controller.extractTable(1, { format: 'json' });
  assert.equal(table.ok, true);
  const { headers, rows } = JSON.parse(table.download.body);
  for (const text of [headers[0], rows[0][0], table.detail]) {
    assert.match(text, /Keep Bearer \(filled, 24 chars\)/);
    for (const secret of secrets) assert.equal(text.includes(secret), false);
  }
});

test('observation scrubbing masks stored values that look like length markers', async () => {
  const secret = '(filled, 5 chars)';
  const selfMaskingSecret = '(filled, 18 chars)';
  const existingMask = '(filled, 9 chars)';
  const { controller } = createObservationHarness({
    failIsolatedWorld: true,
    echoedText: `${secret} ${selfMaskingSecret} ${existingMask}`,
  });
  controller.rememberStoredSecrets(
    controller.storedSecretsByTab.get(1), 'm2', [secret, selfMaskingSecret], null, ['login.example.com'],
  );
  const expected = '(filled, 17 chars) (filled, 018 chars) (filled, 9 chars)';

  const snapshot = await controller.takeSnapshot(1);
  assert.equal(snapshot.visibleText, expected);

  const read = await controller.readText(1);
  assert.equal(read.download.text, expected);

  const table = await controller.extractTable(1, { format: 'json' });
  assert.deepEqual(JSON.parse(table.download.body), { headers: [expected], rows: [[expected]] });
});

for (const [fragment, existingMask, maskedSecret] of [
  ['(filled', '(filled, 9 chars)', '•••'],
  ['ill', '(filled, 9 chars)', '•••'],
  ['123', '(filled, 123 chars)', `(filled, ${OTHER.length} chars)`],
  ['1', '(filled, 1 chars)', '•••'],
]) {
  test(`observation scrubbing hides a length marker containing ${JSON.stringify(fragment)}`, async () => {
    const { controller } = createObservationHarness({
      failIsolatedWorld: true,
      echoedText: `Existing: ${existingMask}; literal: ${OTHER}`,
    });
    controller.rememberStoredSecrets(
      controller.storedSecretsByTab.get(1), 'm2', [fragment, OTHER], null, ['login.example.com'],
    );
    const expected = `Existing: •••; literal: ${maskedSecret}`;

    const snapshot = await controller.takeSnapshot(1);
    assert.equal(snapshot.visibleText, expected);

    const read = await controller.readText(1);
    assert.equal(read.download.text, expected);

    const table = await controller.extractTable(1, { format: 'json' });
    assert.deepEqual(JSON.parse(table.download.body), { headers: [expected], rows: [[expected]] });
  });
}

for (const mode of ['isolated', 'fallback', 'child', 'cross-domain child']) {
  test(`scrubs echoed truncated secrets from observations in ${mode} scope`, async () => {
    const fragment = 'sec-v';
    const innocent = `한${fragment}2`;
    const echoedText = `typed (${fragment}); ${innocent}`;
    const expected = mode === 'cross-domain child' ? echoedText : `typed ((filled, 5 chars)); ${innocent}`;
    const { controller, evaluations } = createObservationHarness({
      failIsolatedWorld: mode === 'fallback',
      childSession: mode.endsWith('child'),
      frameUrl: mode === 'cross-domain child' ? 'https://other.example.com/page' : 'https://login.example.com:8443/session',
      topUrl: LOGIN,
      echoedText,
    });
    controller.rememberStoredSecrets(controller.storedSecretsByTab.get(1), 'm2', ['sec-value-1', fragment], null, ['login.example.com']);

    const snapshot = await controller.takeSnapshot(1);
    assert.ok(snapshot.visibleText.includes(expected));
    if (mode !== 'cross-domain child') assert.ok(!snapshot.visibleText.includes(echoedText));

    const read = await controller.readText(1);
    assert.ok(read.download.text.includes(expected));
    if (mode !== 'cross-domain child') assert.ok(!read.detail.includes(echoedText));
    if (!mode.endsWith('child')) {
      const refRead = await controller.readText(1, { ref: '1' });
      assert.equal(refRead.download.text, expected);
    }

    const table = await controller.extractTable(1, { format: 'json' });
    assert.deepEqual(JSON.parse(table.download.body), { headers: [expected], rows: [[expected]] });
    if (mode !== 'cross-domain child') assert.ok(!table.detail.includes(echoedText));
    assert.ok(evaluations.every(({ contextId, expression }) => contextId || !expression.includes(fragment)));
  });
}

test('scrubSecretText masks a short digit secret beside letters but not inside a longer number', () => {
  const pin = [{ value: '123' }];
  assert.equal(scrubSecretText('123', pin), '(filled, 3 chars)');
  assert.equal(scrubSecretText('PIN: 123', pin), 'PIN: (filled, 3 chars)');
  assert.equal(scrubSecretText('PIN123', pin), 'PIN(filled, 3 chars)');
  assert.equal(scrubSecretText('A123B', pin), 'A(filled, 3 chars)B');
  assert.equal(scrubSecretText('코드123를 입력하세요', pin), '코드(filled, 3 chars)를 입력하세요');
  assert.equal(scrubSecretText('1234', pin), '1234');
  assert.equal(scrubSecretText('0123', pin), '0123');
  assert.equal(scrubSecretText('PIN123 vs 1234', pin), 'PIN(filled, 3 chars) vs 1234');
  assert.equal(scrubSecretText('한sec-v2 and (sec-v)', [{ value: 'sec-v' }]), '한sec-v2 and ((filled, 5 chars))');
  assert.equal(scrubSecretText(`x${SECRET}y`, [{ value: SECRET }]), `x(filled, ${SECRET.length} chars)y`);
  assert.equal(scrubSecretText('x!abc', [{ value: '!abc' }]), 'x(filled, 4 chars)');
});

test('snapshot field values mask an embedded short secret while body text keeps word boundaries', () => {
  const scrubbed = scrubSnapshotOutput({
    visibleText: 'Item 20x and Item 20 code and order 1234',
    interactiveElements: [
      { tag: 'input', text: '20x', value: '20x', context: { kind: 'group', text: 'Item 20x', head: '123', tail: '20', idText: 'Item 123' } },
      { tag: 'input', text: 'Note', value: 'ABC123', context: { kind: 'group', text: 'Item 20 code' } },
      { tag: 'button', text: 'PIN123', value: 'go' },
    ],
  }, [{ value: '20' }, { value: '123' }]);
  assert.equal(scrubbed.visibleText, 'Item 20x and Item (filled, 2 chars) code and order 1234');
  assert.equal(scrubbed.interactiveElements[0].context.text, 'Item 20x');
  assert.equal(scrubbed.interactiveElements[0].context.head, undefined);
  assert.equal(scrubbed.interactiveElements[0].context.tail, undefined);
  assert.equal(scrubbed.interactiveElements[0].context.idText, undefined);
  assert.equal(scrubbed.interactiveElements[0].value, '(filled, 2 chars)x');
  assert.equal(scrubbed.interactiveElements[0].text, '(filled, 2 chars)x');
  assert.equal(scrubbed.interactiveElements[1].context.text, 'Item (filled, 2 chars) code');
  assert.equal(scrubbed.interactiveElements[1].value, 'ABC(filled, 3 chars)');
  assert.equal(scrubbed.interactiveElements[1].text, 'Note');
  assert.equal(scrubbed.interactiveElements[2].text, 'PIN123');
  assert.equal(scrubbed.interactiveElements[2].value, 'go');
});

test('fallback snapshot field-scrubs short secrets embedded in contenteditable text', async () => {
  const { controller } = createObservationHarness({
    failIsolatedWorld: true,
    snapshotInteractiveElements: [{ tag: 'div', role: 'textbox', text: 'PIN123', value: 'PIN123' }],
  });
  controller.rememberStoredSecrets(
    controller.storedSecretsByTab.get(1), 'pin', ['123'], null, ['login.example.com'],
  );

  const snapshot = await controller.takeSnapshot(1);

  assert.equal(snapshot.interactiveElements[0].text, 'PIN(filled, 3 chars)');
  assert.equal(snapshot.interactiveElements[0].value, 'PIN(filled, 3 chars)');
});


test('fallback find masks a short digit secret beside letters but not inside a longer number', async () => {
  const { controller } = createObservationHarness({
    failIsolatedWorld: true,
    findText: 'PIN123 vs 1234 and 코드123를',
  });
  controller.rememberStoredSecrets(
    controller.storedSecretsByTab.get(1), 'pin', ['123'], null, ['login.example.com'],
  );
  const found = await controller.find(1, { query: 'PIN' });
  assert.equal(found.ok, true);
  assert.equal(found.detail, 'found "PIN(filled, 3 chars) vs 1234 and 코드(filled, 3 chars)를" - listed in the next observation, tagged (found)');
});

function findValueElement(tag, { value = '', placeholder = '', ariaLabel = '', text = '', contenteditable } = {}) {
  const element = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    value,
    textContent: text,
    innerText: text,
    childNodes: [],
    children: [],
    parentElement: null,
    attrs: {
      ...(placeholder ? { placeholder } : {}),
      ...(ariaLabel ? { 'aria-label': ariaLabel } : {}),
      ...(contenteditable != null ? { contenteditable } : {}),
    },
    isContentEditable: contenteditable === '' || contenteditable === 'true' || contenteditable === 'plaintext-only',
    getAttribute(name) {
      return Object.hasOwn(this.attrs, name) ? this.attrs[name] : null;
    },
    hasAttribute(name) {
      return Object.hasOwn(this.attrs, name);
    },
    setAttribute(name, next) {
      this.attrs[name] = String(next);
    },
    getRootNode() {
      return { host: null };
    },
    scrollIntoView() {},
    matches(selector) {
      if (selector === 'dialog:modal' || selector === ':popover-open') return false;
      if (['INPUT', 'TEXTAREA', 'BUTTON', 'A', 'SELECT'].includes(this.tagName)) return true;
      const editable = this.getAttribute('contenteditable');
      return editable === '' || editable === 'true' || editable === 'plaintext-only';
    },
    checkVisibility() {
      return true;
    },
    getBoundingClientRect() {
      return { x: 0, y: 0, width: 16, height: 16, top: 0, left: 0, bottom: 16, right: 16 };
    },
  };
  if (text) {
    element.childNodes = [{ nodeType: 3, textContent: text, data: text, parentElement: element }];
  }
  return element;
}

function runFindValueScript(query, element) {
  const document = {
    querySelectorAll(selector) {
      const text = String(selector);
      if (text === '*' || text === 'iframe, frame') return [];
      return [element];
    },
  };
  element.ownerDocument = document;
  return new Function('document', `return ${buildFindScript(query)}`)(document);
}

test('fallback find masks a short digit secret inside an input value', async () => {
  const input = findValueElement('input', { value: '1234' });
  const scriptResult = runFindValueScript('123', input);
  assert.equal(scriptResult.ok, true);
  assert.equal(scriptResult.text, '1234');
  assert.equal(scriptResult.fieldValue, true);
  const labeled = runFindValueScript('code', findValueElement('input', { value: '1234', placeholder: 'code' }));
  assert.equal(labeled.text, 'code');
  assert.equal(labeled.fieldValue, undefined);

  const { controller } = createObservationHarness({ failIsolatedWorld: true });
  controller.rememberStoredSecrets(
    controller.storedSecretsByTab.get(1), 'pin', ['123'], null, ['login.example.com'],
  );
  const evaluate = controller.evaluate;
  controller.evaluate = (target, expression, options) => {
    if (String(expression).includes('listed')) return scriptResult;
    return evaluate(target, expression, options);
  };
  const found = await controller.find(1, { query: '123' });
  assert.equal(found.ok, true);
  assert.equal(found.detail, 'found "(filled, 3 chars)4" - listed in the next observation, tagged (found)');
});

test('find field-scrubs a short digit secret when a label repeats the matching input value', async () => {
  const overlapping = runFindValueScript('123', findValueElement('input', { value: '1234', placeholder: '1234' }));
  assert.equal(overlapping.text, '1234');
  assert.equal(overlapping.fieldValue, true);
  const ariaLabel = runFindValueScript('123', findValueElement('input', { value: '1234', ariaLabel: '1234' }));
  assert.equal(ariaLabel.text, '1234');
  assert.equal(ariaLabel.fieldValue, true);
  const embedded = runFindValueScript('123', findValueElement('input', { value: '123', placeholder: 'order 12345' }));
  assert.equal(embedded.text, 'order 12345');
  assert.equal(embedded.fieldValue, true);
  const labelOnly = runFindValueScript('123', findValueElement('input', { placeholder: '1234' }));
  assert.equal(labelOnly.text, '1234');
  assert.equal(labelOnly.fieldValue, undefined);
  const otherValue = runFindValueScript('123', findValueElement('input', { value: '9999', placeholder: '1234' }));
  assert.equal(otherValue.text, '1234');
  assert.equal(otherValue.fieldValue, undefined);

  const findWith = async (result, failIsolatedWorld) => {
    const { controller } = createObservationHarness({ failIsolatedWorld });
    controller.rememberStoredSecrets(
      controller.storedSecretsByTab.get(1), 'pin', ['123'], null, ['login.example.com'],
    );
    const evaluate = controller.evaluate;
    controller.evaluate = (target, expression, options) => {
      if (String(expression).includes('listed')) return result;
      return evaluate(target, expression, options);
    };
    return controller.find(1, { query: '123' });
  };
  const masked = 'found "(filled, 3 chars)4" - listed in the next observation, tagged (found)';
  assert.equal((await findWith(overlapping, true)).detail, masked);
  assert.equal((await findWith(overlapping, false)).detail, masked);
  assert.equal((await findWith(ariaLabel, false)).detail, masked);
  assert.equal(
    (await findWith(embedded, true)).detail,
    'found "order (filled, 3 chars)45" - listed in the next observation, tagged (found)',
  );
  assert.equal(
    (await findWith(labelOnly, true)).detail,
    'found "1234" - listed in the next observation, tagged (found)',
  );
});

test('find field-scrubs a short secret that crosses the result length limit', async () => {
  const value = `${'a'.repeat(79)}123`;
  const scriptResult = runFindValueScript('a', findValueElement('input', { value }));
  assert.equal(scriptResult.ok, true);
  assert.equal(scriptResult.text, value);
  assert.equal(scriptResult.fieldValue, true);

  const findWith = async (result, failIsolatedWorld) => {
    const { controller } = createObservationHarness({ failIsolatedWorld });
    controller.rememberStoredSecrets(
      controller.storedSecretsByTab.get(1), 'pin', ['123'], null, ['login.example.com'],
    );
    const evaluate = controller.evaluate;
    controller.evaluate = (target, expression, options) => {
      if (String(expression).includes('listed')) return result;
      return evaluate(target, expression, options);
    };
    return controller.find(1, { query: 'a' });
  };
  const shown = `${'a'.repeat(79)}(`;
  const detail = `found "${shown}" - listed in the next observation, tagged (found)`;
  assert.equal((await findWith(scriptResult, true)).detail, detail);
  assert.equal((await findWith(scriptResult, false)).detail, detail);

  const longValue = 'b'.repeat(120);
  const longResult = runFindValueScript('b', findValueElement('input', { value: longValue }));
  assert.equal(longResult.text, longValue);
  const unscoped = new CdpController();
  unscoped.withSession = async (_tabId, fn) => fn({ tabId: 1 });
  unscoped.scopeFor = async () => ({});
  unscoped.evaluateScoped = async () => longResult;
  const clipped = await unscoped.find(1, { query: 'b' });
  assert.equal(clipped.detail, `found "${'b'.repeat(80)}" - listed in the next observation, tagged (found)`);
});

test('find field-scrubs a short digit secret inside a contenteditable value', async () => {
  const editor = findValueElement('div', { text: '1234', contenteditable: 'true' });
  const scriptResult = runFindValueScript('123', editor);
  assert.equal(scriptResult.ok, true);
  assert.equal(scriptResult.text, '1234');
  assert.equal(scriptResult.fieldValue, true);
  const plaintext = runFindValueScript('123', findValueElement('div', { text: '1234', contenteditable: 'plaintext-only' }));
  assert.equal(plaintext.text, '1234');
  assert.equal(plaintext.fieldValue, true);
  const emptyAttr = runFindValueScript('123', findValueElement('div', { text: '1234', contenteditable: '' }));
  assert.equal(emptyAttr.fieldValue, true);
  const nested = findValueElement('p', { text: '1234' });
  nested.isContentEditable = true;
  const inherited = runFindValueScript('123', nested);
  assert.equal(inherited.text, '1234');
  assert.equal(inherited.fieldValue, true);
  const body = runFindValueScript('123', findValueElement('div', { text: '1234' }));
  assert.equal(body.text, '1234');
  assert.equal(body.fieldValue, undefined);

  const findWith = async (result, failIsolatedWorld) => {
    const { controller } = createObservationHarness({ failIsolatedWorld });
    controller.rememberStoredSecrets(
      controller.storedSecretsByTab.get(1), 'pin', ['123'], null, ['login.example.com'],
    );
    const evaluate = controller.evaluate;
    controller.evaluate = (target, expression, options) => {
      if (String(expression).includes('listed')) return result;
      return evaluate(target, expression, options);
    };
    return controller.find(1, { query: '123' });
  };
  const masked = 'found "(filled, 3 chars)4" - listed in the next observation, tagged (found)';
  assert.equal((await findWith(scriptResult, true)).detail, masked);
  assert.equal((await findWith(scriptResult, false)).detail, masked);
  assert.equal(
    (await findWith(inherited, false)).detail,
    'found "(filled, 3 chars)4" - scrolled into view',
  );
});

test('child-frame fallback find masks a short digit secret inside an input value', async () => {
  const { controller } = createObservationHarness({
    childSession: true,
    findText: '1234',
    findFieldValue: true,
  });
  controller.rememberStoredSecrets(
    controller.storedSecretsByTab.get(1), 'pin', ['123'], null, ['login.example.com'],
  );
  const found = await controller.find(1, { query: '123' });
  assert.equal(found.ok, true);
  assert.equal(found.detail, 'found "(filled, 3 chars)4" - listed in the next observation, tagged (found)');
});

test('fallback find does not field-scrub an input value outside the secret domain', async () => {
  const { controller } = createObservationHarness({
    failIsolatedWorld: true,
    frameUrl: 'https://other.example.com/page',
    findText: '1234',
    findFieldValue: true,
  });
  controller.rememberStoredSecrets(
    controller.storedSecretsByTab.get(1), 'pin', ['123'], null, ['login.example.com'],
  );
  const found = await controller.find(1, { query: '123' });
  assert.equal(found.ok, true);
  assert.equal(found.detail, 'found "1234" - listed in the next observation, tagged (found)');
});

test('fallback ref read of an input masks a short secret inside the value', async () => {
  const { controller } = createObservationHarness({ failIsolatedWorld: true });
  controller.rememberStoredSecrets(
    controller.storedSecretsByTab.get(1), 'pin', ['123'], null, ['login.example.com'],
  );
  const evaluate = controller.evaluate;
  controller.evaluate = (target, expression, options) => {
    if (String(expression).includes("source: 'ref ")) {
      return { ok: true, text: 'ABC123', source: 'ref 1', fieldValue: true };
    }
    return evaluate(target, expression, options);
  };
  const read = await controller.readText(1, { ref: '1' });
  assert.equal(read.ok, true);
  assert.equal(read.download.text, 'ABC(filled, 3 chars)');
});

test('buildActionQuery slices history before redaction, projects elements, and skips scanning screenshot base64', () => {
  const loop = new AgentLoop({ cdpController: { getModelShotInfo: () => null } });
  const baseVault = createSecretVault(PW_ON_LOGIN);
  const redactedInputs = [];
  loop.secretVault = {
    ...baseVault,
    redact(value) {
      redactedInputs.push(value);
      return baseVault.redact(value);
    },
  };
  loop.history = Array.from({ length: QUERY_ACTION_HISTORY_LIMIT + 12 }, (_, index) => ({
    step: index + 1,
    action: 'click',
    reason: index === 0 ? `old ${SECRET}` : `step ${index + 1} ${SECRET}`,
  }));
  const screenshot = { mimeType: 'image/jpeg', caption: `Caption ${SECRET}`, data: `BASE64_${SECRET}_BLOB` };
  const query = loop.buildActionQuery(
    {
      url: LOGIN,
      title: `Title ${SECRET}`,
      visibleText: `Visible ${SECRET}`,
      interactiveElements: [
        { ref: 1, tag: 'button', role: 'button', text: `Send ${SECRET}`, region: 'main', rect: { x: 0, y: 0, width: 10, height: 10 } },
      ],
    },
    { consoleText: `log ${SECRET}`, networkText: '' },
    '',
    { screenshot },
  );
  assert.equal(query.history.length, QUERY_ACTION_HISTORY_LIMIT);
  assert.equal(query.history[0].step, 13);
  assert.equal(query.title, 'Title {{secret:pw}}');
  assert.equal(query.snapshotText, 'Visible {{secret:pw}}');
  assert.deepEqual(query.interactiveElements, [{ ref: 1, region: 'main', line: '[1] button "Send {{secret:pw}}"' }]);
  assert.equal(query.consoleText, 'log {{secret:pw}}');
  assert.deepEqual(query.screenshot, { mimeType: 'image/jpeg', caption: 'Caption {{secret:pw}}', data: screenshot.data });
  const queryRedactInput = redactedInputs.find((input) => input && typeof input === 'object' && 'history' in input);
  assert.ok(queryRedactInput);
  assert.equal(queryRedactInput.history.length, QUERY_ACTION_HISTORY_LIMIT);
  assert.deepEqual(queryRedactInput.screenshot, { mimeType: 'image/jpeg', caption: `Caption ${SECRET}` });
  assert.equal('data' in queryRedactInput.screenshot, false);

  const trimmedRasterQuery = loop.buildActionQuery(
    { url: LOGIN, title: 'Title', visibleText: 'Body', interactiveElements: [] },
    { consoleText: '', networkText: '' },
    '',
    { screenshot: { mimeType: ' Image/PNG ', caption: `Caption ${SECRET}`, data: `PNG_${SECRET}_BLOB` } },
  );
  assert.deepEqual(trimmedRasterQuery.screenshot, { mimeType: ' Image/PNG ', caption: 'Caption {{secret:pw}}', data: `PNG_${SECRET}_BLOB` });

  const svgImageQuery = loop.buildActionQuery(
    { url: LOGIN, title: 'Title', visibleText: 'Body', interactiveElements: [] },
    { consoleText: '', networkText: '' },
    '',
    { screenshot: { mimeType: 'image/svg+xml', data: `<svg><text>${SECRET}</text></svg>` } },
  );
  assert.deepEqual(svgImageQuery.screenshot, { mimeType: 'image/svg+xml', data: '<svg><text>{{secret:pw}}</text></svg>' });

  const nonImageQuery = loop.buildActionQuery(
    { url: LOGIN, title: 'Title', visibleText: 'Body', interactiveElements: [] },
    { consoleText: '', networkText: '' },
    '',
    { screenshot: { mimeType: 'text/plain', data: `TEXT_${SECRET}` } },
  );
  assert.deepEqual(nonImageQuery.screenshot, { mimeType: 'text/plain', data: 'TEXT_{{secret:pw}}' });

  const missingMimeQuery = loop.buildActionQuery(
    { url: LOGIN, title: 'Title', visibleText: 'Body', interactiveElements: [] },
    { consoleText: '', networkText: '' },
    '',
    { screenshot: { data: `RAW_${SECRET}` } },
  );
  assert.deepEqual(missingMimeQuery.screenshot, { data: 'RAW_{{secret:pw}}' });
});

test('refreshSecretVault preserves vault identity when unchanged and re-redacts snapshot when secrets change mid-run', async (t) => {
  const previousChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = previousChrome; });
  let storedEntries = [...PW_ON_LOGIN];
  const tab = { id: 1, windowId: 1, url: LOGIN, title: 'Login' };
  globalThis.chrome = {
    tabs: {
      get: async () => tab,
      query: async () => [tab],
    },
    storage: {
      local: {
        get: async () => ({ secretValues: storedEntries }),
      },
    },
  };
  let observedSnapshot = null;
  const queries = [];
  const loop = new AgentLoop({
    cdpController: {
      beginSession: async () => {},
      endSession: async () => {},
      takeSnapshot: async () => ({
        url: LOGIN,
        title: `Login ${SECRET} ${OTHER}`,
        visibleText: `Body ${SECRET} ${OTHER}`,
        blockingDialog: { type: 'confirm', message: `Confirm ${SECRET}` },
        interactiveElements: [
          { ref: 1, tag: 'button', role: 'button', text: `Go ${SECRET} ${OTHER}`, region: 'main' },
        ],
      }),
      click: async () => ({ ok: true }),
    },
  });
  let vaultAfterStep1 = null;
  let vaultAfterStep2 = null;
  let reRedactedAfterVaultChange = null;
  const redactInputsOnStep1 = [];
  const originalBuildActionQuery = loop.buildActionQuery.bind(loop);
  loop.buildActionQuery = (snapshot, logs, repeatNote, options) => {
    if (queries.length === 0) {
      observedSnapshot = snapshot;
      const baseVault = loop.secretVault;
      const origRedact = baseVault.redact;
      baseVault.redact = (value) => {
        redactInputsOnStep1.push(value);
        return origRedact(value);
      };
      try {
        return originalBuildActionQuery(snapshot, logs, repeatNote, options);
      } finally {
        baseVault.redact = origRedact;
      }
    }
    return originalBuildActionQuery(snapshot, logs, repeatNote, options);
  };
  const result = await loop.start({
    goal: 'Sign in',
    targetTabId: tab.id,
    bridgeClient: {
      async queryAction(query) {
        queries.push(query);
        if (queries.length === 1) {
          vaultAfterStep1 = loop.secretVault;
          return { success: true, action: { action: 'click', ref: 1 } };
        }
        if (queries.length === 2) {
          vaultAfterStep2 = loop.secretVault;
          storedEntries = [...PW_ON_LOGIN, { name: 'other', value: OTHER, domains: ['login.example.com'] }];
          await loop.refreshSecretVault();
          reRedactedAfterVaultChange = originalBuildActionQuery(observedSnapshot, { consoleText: '', networkText: '' }, '', {});
          return { success: true, action: { action: 'done', message: 'ok' } };
        }
        return { success: true, action: { action: 'done', message: 'ok' } };
      },
      stop() {},
    },
    vision: false,
    maxSteps: 4,
  });
  assert.equal(result.success, true);
  assert.equal(vaultAfterStep2, vaultAfterStep1, 'unchanged secret entries must keep the same vault instance');
  assert.equal(redactInputsOnStep1.length, 1);
  assert.equal('snapshotText' in redactInputsOnStep1[0], false, 'already-redacted snapshot fields must not be re-redacted');
  assert.equal('interactiveElements' in redactInputsOnStep1[0], false, 'already-redacted elements must not be re-redacted');
  assert.equal(queries[0].dialogMessage, 'Confirm {{secret:pw}}');
  assert.equal(queries[0].dialogType, 'confirm');
  assert.equal(Object.isFrozen(observedSnapshot), true, 'registered snapshot must be frozen after observeTurn');
  assert.equal(Object.isFrozen(observedSnapshot.interactiveElements), true);
  assert.equal(Object.isFrozen(observedSnapshot.interactiveElements[0]), true);
  assert.throws(() => { observedSnapshot.visibleText = `raw ${SECRET}`; }, TypeError);
  assert.throws(() => { observedSnapshot.interactiveElements[0].text = `raw ${SECRET}`; }, TypeError);
  assert.deepEqual(queries[0].interactiveElements, [{ ref: 1, region: 'main', line: `[1] button "Go {{secret:pw}} ${OTHER}"` }]);
  assert.notEqual(loop.secretVault, vaultAfterStep1, 'changed secret entries must produce a new vault instance');
  assert.equal(reRedactedAfterVaultChange.title, 'Login {{secret:pw}} {{secret:other}}');
  assert.equal(reRedactedAfterVaultChange.snapshotText, 'Body {{secret:pw}} {{secret:other}}');
  assert.deepEqual(reRedactedAfterVaultChange.interactiveElements, [{ ref: 1, region: 'main', line: '[1] button "Go {{secret:pw}} {{secret:other}}"' }]);
});

test('startPanelShot delivers panel screenshot to step logs without mutating frozen snapshots', async (t) => {
  const previousChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = previousChrome; });
  const tab = { id: 1, windowId: 1, url: LOGIN, title: 'Login' };
  globalThis.chrome = {
    tabs: {
      get: async () => tab,
      query: async () => [tab],
    },
    storage: {
      local: {
        get: async () => ({ secretValues: [] }),
      },
    },
  };
  const stepLogs = [];
  const loop = new AgentLoop({
    cdpController: {
      beginSession: async () => {},
      endSession: async () => {},
      takeSnapshot: async () => ({
        url: LOGIN,
        title: 'Login',
        visibleText: 'Ready',
        interactiveElements: [],
      }),
      capturePanelShot: async () => 'panel-shot-data',
    },
    onStepLog: (entry) => stepLogs.push(entry),
  });
  const result = await loop.start({
    goal: 'Done',
    targetTabId: tab.id,
    bridgeClient: {
      async queryAction() {
        return { success: true, action: { action: 'done', message: 'finished' } };
      },
      stop() {},
    },
    vision: true,
    maxSteps: 2,
  });
  assert.equal(result.success, true);
  assert.equal(stepLogs.at(-1)?.screenshot, 'panel-shot-data');
});

test('CdpController freezes cached snapshots so AgentLoop run followed by MCP observe_current_tab safely hits cache', async (t) => {
  const previousChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = previousChrome; });
  const tab = { id: 1, windowId: 1, url: LOGIN, title: 'Cached Page' };
  globalThis.chrome = {
    runtime: { lastError: null },
    tabs: {
      get: async () => tab,
      query: async () => [tab],
    },
    storage: {
      local: {
        get: async () => ({ secretValues: [] }),
      },
    },
    debugger: {
      attach: async () => {},
      detach: async () => {},
      sendCommand: (_target, _method, _params, callback) => callback({}),
      onEvent: { addListener() {}, removeListener() {} },
    },
  };
  const cdp = new CdpController();
  let domReads = 0;
  cdp.readMainDocument = async () => ({ id: 'doc-1', url: LOGIN });
  cdp.scopeFor = async () => ({ tabId: 1 });
  cdp.evaluateScoped = async () => ({ url: LOGIN, fingerprint: 'stable-fp-1' });
  cdp.collectChildFrames = async () => {};
  cdp.readDomSnapshot = async () => {
    domReads += 1;
    return {
      url: LOGIN,
      title: 'Cached Page',
      visibleText: 'Hello cached world',
      visibleTextParts: [{ url: LOGIN, text: 'Hello cached world', documentSources: [LOGIN] }],
      documentSources: [LOGIN],
      unreadFrames: ['https://child.example.com/frame'],
      interactiveElements: [
        { ref: 1, tag: 'button', role: 'button', text: 'Continue', region: 'main', inViewport: true },
      ],
    };
  };

  const emptyVault = createSecretVault([]);
  const observeViaMcp = () => handleMcpPanelRequest(
    { tool: 'observe_current_tab', args: {} },
    {
      tryLock: () => () => {},
      observeTab: async () => emptyVault.redact(await cdp.takeSnapshot(tab.id, { discoverSiteTools: false })),
    },
  );

  let cachedMcpReply = null;
  const loop = new AgentLoop({ cdpController: cdp });
  const runResult = await loop.start({
    goal: 'Inspect page',
    targetTabId: tab.id,
    bridgeClient: {
      async queryAction() {
        assert.equal(domReads, 1);
        assert.equal(Object.isFrozen(cdp.cachedSnapshot), true);
        assert.equal(Object.isFrozen(cdp.cachedSnapshot.documentSources), true);
        assert.equal(Object.isFrozen(cdp.cachedSnapshot.unreadFrames), true);
        assert.equal(Object.isFrozen(cdp.cachedSnapshot.visibleTextParts), true);
        assert.equal(Object.isFrozen(cdp.cachedSnapshot.interactiveElements), true);
        cachedMcpReply = await observeViaMcp();
        assert.equal(domReads, 1, 'MCP observe_current_tab should reuse the frozen cached snapshot');
        return { success: true, action: { action: 'done', message: 'inspected' } };
      },
      stop() {},
    },
    vision: false,
    maxSteps: 2,
  });
  assert.equal(runResult.success, true);
  assert.equal(cachedMcpReply?.ok, true);
  assert.equal(cachedMcpReply?.result.title, 'Cached Page');
  assert.equal(cachedMcpReply?.result.unreadFrameCount, 1);
  assert.equal(cachedMcpReply?.result.observationIncomplete, true);
  assert.match(cachedMcpReply?.result.elements || '', /Continue/);

  let postRunSnapshot = null;
  const postRunMcpReply = await handleMcpPanelRequest(
    { tool: 'observe_current_tab', args: {} },
    {
      tryLock: () => () => {},
      observeTab: async () => {
        postRunSnapshot = await cdp.takeSnapshot(tab.id, { discoverSiteTools: false });
        return emptyVault.redact(postRunSnapshot);
      },
    },
  );
  assert.equal(postRunMcpReply.ok, true);
  assert.equal(postRunMcpReply.result.title, 'Cached Page');
  assert.equal(Object.isFrozen(postRunSnapshot), true);
  assert.equal(Object.isFrozen(postRunSnapshot.documentSources), true);
  assert.equal(Object.isFrozen(postRunSnapshot.unreadFrames), true);
});

test('CdpController snapshot freezing clones log rows so subsequent network events keep mutating networkLogs', async (t) => {
  const previousChrome = globalThis.chrome;
  const tab = { id: 12, windowId: 1, url: LOGIN, title: 'Network Page' };
  let debuggerListener = null;
  globalThis.chrome = {
    runtime: { lastError: null },
    tabs: {
      get: async () => tab,
      query: async () => [tab],
    },
    debugger: {
      attach: async () => {},
      detach: async () => {},
      sendCommand: (_target, _method, _params, callback) => callback({}),
      onEvent: {
        addListener(fn) { debuggerListener = fn; },
        removeListener(fn) { if (debuggerListener === fn) debuggerListener = null; },
      },
    },
  };
  const cdp = new CdpController();
  t.after(async () => {
    await cdp.endSession();
    globalThis.chrome = previousChrome;
  });
  cdp.readMainDocument = async () => ({ id: 'doc-12', url: LOGIN });
  cdp.scopeFor = async () => ({ tabId: 12 });
  cdp.evaluateScoped = async () => ({ url: LOGIN, fingerprint: 'stable-fp-12' });
  cdp.collectChildFrames = async () => {};
  cdp.readDomSnapshot = async () => ({
    url: LOGIN,
    title: 'Network Page',
    visibleText: 'Loading',
    interactiveElements: [],
    documentSources: [LOGIN],
  });

  await cdp.beginSession(12);
  assert.equal(typeof debuggerListener, 'function');

  cdp.pushConsole('log', 'initial console line');
  debuggerListener({ tabId: 12 }, 'Network.requestWillBeSent', {
    requestId: 'r1',
    type: 'Fetch',
    request: { method: 'GET', url: 'https://example.com/a.js' },
  });
  debuggerListener({ tabId: 12 }, 'Network.requestWillBeSent', {
    requestId: 'r-redir',
    type: 'Fetch',
    request: { method: 'GET', url: 'https://example.com/old' },
  });
  debuggerListener({ tabId: 12 }, 'Network.requestWillBeSent', {
    requestId: 'r-fail',
    type: 'Fetch',
    request: { method: 'GET', url: 'https://example.com/fail' },
  });
  debuggerListener({ tabId: 12 }, 'Network.webSocketCreated', {
    requestId: 'ws1',
    url: 'wss://example.com/socket',
  });

  const freshSnapshot = await cdp.takeSnapshot(12, { discoverSiteTools: false });
  const cachedSnapshot = await cdp.takeSnapshot(12, { discoverSiteTools: false });
  const dialogSnap = await cdp.dialogSnapshot(12, { tabId: 12 });

  for (const snap of [freshSnapshot, cachedSnapshot, dialogSnap]) {
    assert.equal(Object.isFrozen(snap.networkLogs), true);
    assert.equal(Object.isFrozen(snap.networkLogs[0]), true);
    assert.equal(Object.isFrozen(snap.consoleLogs), true);
    assert.equal(Object.isFrozen(snap.consoleLogs[0]), true);
    assert.equal(snap.networkLogs[0].status, '');
  }

  assert.doesNotThrow(() => {
    debuggerListener({ tabId: 12 }, 'Network.responseReceived', {
      requestId: 'r1',
      type: 'Fetch',
      response: { url: 'https://example.com/a.js', status: 200 },
    });
    debuggerListener({ tabId: 12 }, 'Network.requestWillBeSent', {
      requestId: 'r-redir',
      type: 'Fetch',
      redirectResponse: { status: 302 },
      request: { method: 'GET', url: 'https://example.com/new' },
    });
    debuggerListener({ tabId: 12 }, 'Network.loadingFailed', {
      requestId: 'r-fail',
      type: 'Fetch',
      errorText: 'net::ERR_FAILED',
    });
    debuggerListener({ tabId: 12 }, 'Network.webSocketHandshakeResponseReceived', {
      requestId: 'ws1',
      response: { status: 101 },
    });
    debuggerListener({ tabId: 12 }, 'Network.webSocketClosed', {
      requestId: 'ws1',
    });
  });

  assert.equal(cdp.networkLogs.find((row) => row.url === 'https://example.com/a.js')?.status, 200);
  const redirected = cdp.networkLogs.find((row) => row.url === 'https://example.com/old');
  assert.equal(redirected?.status, 302);
  assert.equal(redirected?.redirectTo, 'https://example.com/new');
  assert.equal(cdp.networkLogs.find((row) => row.url === 'https://example.com/fail')?.status, 'net::ERR_FAILED');
  const wsRow = cdp.networkLogs.find((row) => row.url === 'wss://example.com/socket');
  assert.equal(wsRow?.status, 101);
  assert.equal(wsRow?.closed, true);
  assert.equal(Object.isFrozen(cdp.networkLogs[0]), false);
  assert.equal(freshSnapshot.networkLogs[0].status, '', 'frozen snapshot log copy stays immutable');
});

test('freezeSnapshotTree deeply freezes unfrozen subtrees including children of shallow-frozen nodes', () => {
  const freshTree = {
    title: 'Root',
    nested: [{ value: 'a' }],
  };
  freezeSnapshotTree(freshTree);
  assert.equal(Object.isFrozen(freshTree), true);
  assert.equal(Object.isFrozen(freshTree.nested), true);
  assert.equal(Object.isFrozen(freshTree.nested[0]), true);

  const mutableChild = { value: 'becomes-frozen' };
  const preFrozenParent = Object.freeze({ child: mutableChild });
  const wrapper = { preFrozenParent };
  freezeSnapshotTree(wrapper);
  assert.equal(Object.isFrozen(wrapper), true);
  assert.equal(Object.isFrozen(preFrozenParent), true);
  assert.equal(Object.isFrozen(mutableChild), true);

  const cyclic = { name: 'cycle' };
  cyclic.self = cyclic;
  freezeSnapshotTree(cyclic);
  assert.equal(Object.isFrozen(cyclic), true);
});

test('buildFindScript redacts body secrets, select options/values, and sensitive input values', () => {
  const runWithTreeWalker = (query, textNode) => {
    let returned = false;
    const doc = {
      querySelectorAll() {
        return [];
      },
      createTreeWalker() {
        return {
          nextNode() {
            if (returned) return null;
            returned = true;
            return textNode;
          },
        };
      },
    };
    textNode.parentElement.ownerDocument = doc;
    return new Function('document', `return ${buildFindScript(query)}`)(doc);
  };

  const apiHolder = findValueElement('p', {});
  apiHolder.matches = () => false;
  const apiTextNode = { nodeType: 3, data: 'api_key: mysecret123', textContent: 'api_key: mysecret123', parentElement: apiHolder };
  const apiResult = runWithTreeWalker('api_key', apiTextNode);
  assert.equal(apiResult.ok, true);
  assert.equal(apiResult.text, 'api_key: (filled, 11 chars)');
  assert.equal(apiResult.text.includes('mysecret123'), false);
  assert.equal(runWithTreeWalker('mysecret123', apiTextNode).ok, false);

  const tokenHolder = findValueElement('p', {});
  tokenHolder.matches = () => false;
  const tokenTextNode = { nodeType: 3, data: 'token sk_live_abcdefghijklmnop', textContent: 'token sk_live_abcdefghijklmnop', parentElement: tokenHolder };
  assert.equal(runWithTreeWalker('sk_live_abcdefghijklmnop', tokenTextNode).ok, false);
  const tokenMatch = runWithTreeWalker('token', tokenTextNode);
  assert.equal(tokenMatch.ok, true);
  assert.equal(tokenMatch.text.includes('sk_live_'), false);

  const optionHolder = findValueElement('option', {});
  optionHolder.matches = () => false;
  const optionTextNode = { nodeType: 3, data: 'Account 123456789012', textContent: 'Account 123456789012', parentElement: optionHolder };
  assert.equal(runWithTreeWalker('123456789012', optionTextNode).ok, false);

  const memo = findValueElement('input', { id: 'memo', type: 'text', value: 'password Secret123' });
  const memoMatch = runFindValueScript('password', memo);
  assert.equal(memoMatch.ok, true);
  assert.equal(memoMatch.text, 'password (filled, 9 chars)');
  assert.equal(memoMatch.text.includes('Secret123'), false);
  assert.equal(runFindValueScript('Secret123', memo).ok, false);

  const select = findValueElement('select', { id: 'plan', value: 'sk_live_abcdefghijklmnop' });
  select.options = [
    { label: 'Basic', text: 'Basic', textContent: 'Basic', value: 'basic' },
    { label: 'Account 123456789012', text: 'Account 123456789012', textContent: 'Account 123456789012', value: 'sk_live_abcdefghijklmnop' },
    { text: 'Fallback 987654321098', value: 'fallback' },
    { label: 'api_key: labelsecret99', text: 'api_key: labelsecret99', value: 'api-key' },
  ];
  Object.defineProperty(select, 'textContent', {
    get() {
      throw new Error('select textContent should not be read when options exist');
    },
  });
  Object.defineProperty(select, 'innerText', {
    get() {
      throw new Error('select innerText should not be read when options exist');
    },
  });
  assert.equal(runFindValueScript('123456789012', select).ok, false);
  assert.equal(runFindValueScript('987654321098', select).ok, false);
  assert.equal(runFindValueScript('labelsecret99', select).ok, false);
  assert.equal(runFindValueScript('sk_live_abcdefghijklmnop', select).ok, false);
  const selectBasic = runFindValueScript('Basic', select);
  assert.equal(selectBasic.ok, true);
  assert.equal(selectBasic.text.includes('123456789012'), false);
  assert.equal(selectBasic.text.includes('987654321098'), false);
  assert.equal(selectBasic.text.includes('labelsecret99'), false);
  assert.equal(selectBasic.text.includes('sk_live_'), false);

  const selectNoOptions = findValueElement('select', { id: 'raw-select', value: 'api_key: mysecret123', text: 'Card 4111 2222 3333 4444' });
  assert.equal(runFindValueScript('mysecret123', selectNoOptions).ok, false);
  assert.equal(runFindValueScript('4111 2222 3333 4444', selectNoOptions).ok, false);
  const selectMasked = runFindValueScript('api_key', selectNoOptions);
  assert.equal(selectMasked.ok, true);
  assert.equal(selectMasked.text.includes('mysecret123'), false);
});

test('find does not expose select option secrets through a containing element', () => {
  const container = findValueElement('p', {});
  const select = findValueElement('select', {});
  const option = findValueElement('option', { text: 'Basic 123456789012' });
  container.childNodes = [select];
  select.parentElement = container;
  const safeOption = findValueElement('option', { text: 'Standard' });
  select.childNodes = [safeOption, option];
  safeOption.parentElement = select;
  option.parentElement = select;
  assert.equal(runFindValueScript('Standard', container).ok, true);
  assert.equal(runFindValueScript('123456789012', container).ok, false);
});

test('find masks selected option secrets in embedded accessible names', () => {
  const button = findValueElement('button', {});
  const select = findValueElement('select', {});
  select.selectedOptions = [{ label: 'Basic' }, { label: 'Account 123456789012' }];
  select.ownerDocument = {};
  select.parentElement = button;
  button.childNodes = [select];
  const name = flatTextOf(button, false, true, 'visible', true);
  assert.match(name, /Basic/);
  assert.doesNotMatch(name, /123456789012/);
});

test('redact masks registered values in nested object keys', () => {
  const vault = createSecretVault(PW_ON_LOGIN);
  const input = { fields: [{ [SECRET]: { type: 'string' }, safe: 1 }] };
  assert.deepEqual(vault.redact(input), { fields: [{ '{{secret:pw}}': { type: 'string' }, safe: 1 }] });
  assert.ok(Object.hasOwn(input.fields[0], SECRET));
});

test('secret value detection recognizes object keys and values even when their masked reference collides', () => {
  const vault = createSecretVault([
    ...PW_ON_LOGIN,
    { name: 'collision', value: '{{secret:pw}}' },
  ]);
  assert.equal(vault.redact(SECRET), '…');
  assert.equal(vault.containsValue({ fields: { [SECRET]: { type: 'string' } } }), true);
  assert.equal(vault.containsValue({ fields: [{ safe: SECRET }] }), true);
  assert.equal(vault.containsValue({ fields: [{ safe: 'string' }] }), false);
  assert.equal(vault.containsValue('{{secret:pw}}'), true);
});
