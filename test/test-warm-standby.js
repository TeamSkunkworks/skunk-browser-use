import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';
import { armIdleClose, closeSession, armStandbySession, claimStandbySession, closeAllStandbySessions, standbySessions, setSessionFactory, resetSessionFactory } from '../bridge/server.js';
import { createSecretVault } from '../extension/secret-values.js';

test('standby renews its idle deadline and isolates connections', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const logs = [];
  t.mock.method(console, 'log', (line) => logs.push(line));
  setSessionFactory((options) => ({
    ...options, proc: { exitCode: null }, dead: false,
    async start() {},
    async close() { this.dead = true; },
  }));
  try {
    const a = {};
    const b = {};
    const first = armStandbySession(a, { scope: 'browser' });
    t.mock.timers.tick(40000);
    assert.equal(armStandbySession(a, { scope: 'browser' }), first);
    const second = armStandbySession(b, { scope: 'browser' });
    assert.equal(first.dead, false);
    t.mock.timers.tick(20000);
    assert.equal(standbySessions.get(a), first);
    const replacement = armStandbySession(b, { scope: 'local-read' });
    assert.equal(second.dead, true);
    assert.equal(first.dead, false);
    assert.equal(claimStandbySession(b, { scope: 'local-read' }), replacement);
    t.mock.timers.tick(40000);
    assert.equal(first.dead, true);
    assert.equal(replacement.dead, false);
    assert.equal(standbySessions.has(a), false);
    const renewed = armStandbySession(a, { scope: 'browser' });
    assert.notEqual(renewed, first);
    assert.equal(claimStandbySession(a, { scope: 'local-read' }), null);
    assert.equal(renewed.dead, true);
    assert.ok(logs.some((line) => /claimed=1 .*unused=1 /.test(line)));
  } finally {
    await closeAllStandbySessions();
    resetSessionFactory();
  }
});

test('late startup failure does not close a replacement or claimed session', async () => {
  let rejectStart;
  setSessionFactory((options) => ({
    ...options, proc: { exitCode: null }, dead: false,
    start() { return new Promise((resolve, reject) => { rejectStart = reject; }); },
    async close() { this.dead = true; },
  }));
  try {
    const ws = {};
    armStandbySession(ws, { scope: 'browser' });
    const rejectOld = rejectStart;
    const replacement = armStandbySession(ws, { scope: 'local-read' });
    rejectOld(new Error('old startup failed'));
    await Promise.resolve();
    assert.equal(standbySessions.get(ws), replacement);
    assert.equal(replacement.dead, false);
    const rejectClaimed = rejectStart;
    assert.equal(claimStandbySession(ws, { scope: 'local-read' }), replacement);
    const next = armStandbySession(ws, { scope: 'browser' });
    rejectClaimed(new Error('claimed startup failed'));
    await Promise.resolve();
    assert.equal(standbySessions.get(ws), next);
    assert.equal(replacement.dead, false);
    assert.equal(next.dead, false);
  } finally {
    await closeAllStandbySessions();
    resetSessionFactory();
  }
});

test('panel throttles preparation while typing and retries after idle expiry', () => {
  const source = fs.readFileSync(new URL('../extension/sidepanel.js', import.meta.url), 'utf8');
  const startMarker = 'let preparedStandby =';
  const endMarker = 'let agentState =';
  const startIdx = source.indexOf(startMarker);
  const endIdx = source.indexOf(endMarker, startIdx === -1 ? 0 : startIdx);
  assert.notEqual(startIdx, -1, `Expected "${startMarker}" in extension/sidepanel.js`);
  assert.notEqual(endIdx, -1, `Expected "${endMarker}" after "${startMarker}" in extension/sidepanel.js`);
  const prepare = source.slice(startIdx, endIdx);
  let now = 0;
  const calls = [];
  const context = vm.createContext({
    runActive: false,
    secretVaultLoaded: true,
    secretVault: createSecretVault([]),
    currentTab: { url: 'https://news.example.com/a' },
    performance: { now: () => now },
    bridgeClient: { isConnected: true, prepareSession: (options) => calls.push(options) },
    agentState: { loggedIn: true },
    selectedAgent: () => ({ backend: 'codex', model: 'model-id', effort: 'low', supportsImages: false }),
    execScope: 'browser',
    modelScreenAllowed: () => false, drawerModelScreenToggle: null,
  });
  vm.runInContext(prepare, context);
  const input = () => vm.runInContext('maybePrepareSession()', context);
  input();
  now = 19999;
  input();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].backend, 'codex');
  assert.equal(calls[0].url, 'https://news.example.com/a');
  context.currentTab = { url: 'https://shop.example.org/item' };
  input();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, 'https://shop.example.org/item');
  now = 39999;
  input();
  assert.equal(calls.length, 3);
  now = 90000;
  input();
  assert.equal(calls.length, 4);
  context.runActive = true;
  now += 20000;
  input();
  assert.equal(calls.length, 4);
  context.runActive = false;
  context.bridgeClient.isConnected = false;
  input();
  assert.equal(calls.length, 4);
  context.bridgeClient.isConnected = true;
  vm.runInContext('preparedStandby = false', context);
  input();
  assert.equal(calls.length, 5);
});

test('idle and standby timers do not retain the event loop', async (t) => {
  const timers = [];
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (...args) => {
    const timer = schedule(...args);
    timers.push(timer);
    return timer;
  });
  setSessionFactory((options) => ({
    ...options, proc: { exitCode: null }, dead: false,
    async start() {},
    async close() { this.dead = true; },
  }));
  const ws = {};
  try {
    armIdleClose(ws);
    armStandbySession(ws, { scope: 'browser' });
    assert.ok(timers.length >= 2);
    assert.ok(timers.every((timer) => !timer.hasRef()));
  } finally {
    await closeSession(ws);
    await closeAllStandbySessions();
    resetSessionFactory();
  }
});
