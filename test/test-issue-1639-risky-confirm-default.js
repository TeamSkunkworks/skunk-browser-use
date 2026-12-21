import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { AgentLoop } from '../extension/agent/loop/agent-loop.js';
import { resolveConfirmRiskyActions } from '../extension/agent/risky-actions.js';

const SHOP_URL = 'https://shop.example.com/cart';
const PAY_BUTTON = { ref: 2, tag: 'button', text: '결제하기', flags: {} };

function snapshotAt(url) {
  return { url, title: '', visibleText: '', interactiveElements: [] };
}

function loopWith(options = {}) {
  return new AgentLoop({ cdpController: {}, ...options });
}

function enforce(loop, url, action, targetElement = null) {
  return loop.actionGuard.enforceRiskyAction(snapshotAt(url), action, targetElement);
}

test('resolveConfirmRiskyActions defaults to on unless the stored value is explicitly false', () => {
  const newProfile = {};
  assert.equal(resolveConfirmRiskyActions(newProfile.confirmRiskyActions), true);
  assert.equal(resolveConfirmRiskyActions(undefined), true);
  assert.equal(resolveConfirmRiskyActions(true), true);
  assert.equal(resolveConfirmRiskyActions(false), false);
});

test('sidepanel applies the same default at startup, on storage changes, and for every run', () => {
  const source = readFileSync(new URL('../extension/sidepanel.js', import.meta.url), 'utf8');
  assert.match(source, /let confirmRiskyActions = true;/);
  assert.match(source, /confirmRiskyActions = resolveConfirmRiskyActions\(stored\.confirmRiskyActions\);/);
  assert.match(source, /confirmRiskyActions = resolveConfirmRiskyActions\(changes\.confirmRiskyActions\.newValue\);/);
  assert.match(source, /const runConfirmRisky = resolveConfirmRiskyActions\(storedRun\.confirmRiskyActions\);/);
  assert.doesNotMatch(source, /stored\.confirmRiskyActions === true/);
  assert.doesNotMatch(source, /storedRun\.confirmRiskyActions === true/);
  assert.doesNotMatch(source, /changes\.confirmRiskyActions\.newValue === true/);
  assert.match(source, /onConfirmRisky: isScheduled \? null : \(info\) => promptUserRiskyConfirmation\(turn, info\)/);
});

test('AgentLoop stores allowed hosts and confirmed origins on actionGuard', () => {
  const loop = loopWith({ allowedHosts: ['shop.example.com'], confirmRiskyActions: true });
  loop.actionGuard.reset({ allowedHosts: ['shop.example.com'], confirmedOrigins: ['https://pay.example.com'] });
  assert.deepEqual(loop.actionGuard.allowedHosts, ['shop.example.com']);
  assert.deepEqual([...loop.actionGuard.riskyState.confirmedOrigins], ['https://pay.example.com']);
  assert.equal(loop.allowedHosts, undefined);
  assert.equal(loop.riskyState, undefined);
});

test('continue run keeps allowed hosts but drops confirmed origins after permissions change', () => {
  const source = readFileSync(new URL('../extension/sidepanel.js', import.meta.url), 'utf8');
  const resumeFrom = source.match(/turn\.resumeFrom = \{[\s\S]*?\};/);
  assert.ok(resumeFrom, 'turn.resumeFrom block missing');
  assert.match(resumeFrom[0], /allowedHosts: \[\.\.\.\(loop\.actionGuard\?\.allowedHosts \|\| \[\]\)\]/);
  assert.match(resumeFrom[0], /confirmedOrigins: \[\.\.\.\(loop\.actionGuard\?\.riskyState\?\.confirmedOrigins \|\| \[\]\)\]/);
  assert.doesNotMatch(resumeFrom[0], /loop\.(allowedHosts|riskyState)\b/);
  const renderError = source.slice(source.indexOf('function renderInThreadError('), source.indexOf('function syncChatJumpButton('));
  const button = { classList: { toggle() {} } };
  const row = {
    setAttribute() {},
    querySelector: (selector) => selector === '.btn-continue-turn' ? button : { classList: { toggle() {} } },
  };
  const submissions = [];
  const context = {
    secretVault: { redact: (value) => value },
    isLimitOutcome: () => true,
    t: (key) => key,
    icon: () => '',
    escapeHtml: (value) => value,
    document: { createElement: () => row },
    scrollChatToBottom() {},
    tabDomain: () => 'shop.example.com',
    handleUserSubmit: (_goal, options) => submissions.push(options),
    readContinuationGeneration: 1,
  };
  runInNewContext(renderError, context);
  const checkpoint = {
    allowedHosts: ['shop.example.com'],
    confirmedOrigins: ['https://pay.example.com'],
    permissionGeneration: 1,
  };
  context.renderInThreadError('limit', {
    resumeFrom: checkpoint,
    cardsContainer: { appendChild() {} },
  }, { canContinue: true, resumeTab: { id: 1 } });
  button.onclick();
  context.readContinuationGeneration += 1;
  button.onclick();
  assert.deepEqual(submissions.map(({ allowedHosts }) => [...allowedHosts]), [checkpoint.allowedHosts, checkpoint.allowedHosts]);
  assert.deepEqual(submissions.map(({ confirmedOrigins }) => [...confirmedOrigins]), [checkpoint.confirmedOrigins, []]);
});

test('a profile with no stored setting asks before a risky click on the panel confirmation path', async () => {
  const prompts = [];
  const loop = loopWith({
    confirmRiskyActions: resolveConfirmRiskyActions(undefined),
    onConfirmRisky: async (info) => {
      prompts.push(info);
      return 'skip';
    },
  });
  assert.deepEqual(await enforce(loop, SHOP_URL, { action: 'click', ref: 2 }, PAY_BUTTON), { status: 'skip' });
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].kind, 'risky_click');
  assert.equal(prompts[0].actionLabel, '위험 동작 클릭');
  assert.equal(prompts[0].targetHost, 'shop.example.com');
  assert.ok(prompts[0].signal);
});

test('explicit on asks and explicit off runs without asking', async () => {
  const onPrompts = [];
  const onLoop = loopWith({
    confirmRiskyActions: resolveConfirmRiskyActions(true),
    onConfirmRisky: async (info) => {
      onPrompts.push(info.kind);
      return 'allow';
    },
  });
  assert.deepEqual(await enforce(onLoop, SHOP_URL, { action: 'click', ref: 2 }, PAY_BUTTON), { status: 'allow' });
  assert.deepEqual(onPrompts, ['risky_click']);

  const offPrompts = [];
  const offLoop = loopWith({
    confirmRiskyActions: resolveConfirmRiskyActions(false),
    onConfirmRisky: async (info) => {
      offPrompts.push(info.kind);
      return 'stop';
    },
  });
  assert.deepEqual(await enforce(offLoop, SHOP_URL, { action: 'click', ref: 2 }, PAY_BUTTON), { status: 'allow' });
  assert.deepEqual(offPrompts, []);
});

test('reads are not interrupted under the new default', async () => {
  const prompts = [];
  const loop = loopWith({
    confirmRiskyActions: resolveConfirmRiskyActions(undefined),
    onConfirmRisky: async (info) => {
      prompts.push(info.kind);
      return 'stop';
    },
  });
  assert.deepEqual(await enforce(loop, SHOP_URL, { action: 'read' }), { status: 'allow' });
  assert.deepEqual(prompts, []);
});

test('a scheduled run under the new default stops with needs_confirm instead of waiting for a panel card', async () => {
  const prompts = [];
  const logs = [];
  const statuses = [];
  const loop = loopWith({
    isScheduled: true,
    confirmRiskyActions: resolveConfirmRiskyActions(undefined),
    allowRisky: false,
    onStepLog: (entry) => logs.push(entry),
    onStatusChange: (entry) => statuses.push(entry),
    onConfirmRisky: async (info) => {
      prompts.push(info.kind);
      return 'allow';
    },
  });
  const res = await enforce(loop, SHOP_URL, { action: 'click', ref: 2 }, PAY_BUTTON);
  assert.equal(res.status, 'needs_confirm');
  assert.match(res.reason, /안전 모드/);
  assert.match(res.reason, /위험 동작 클릭/);
  assert.match(res.reason, /shop\.example\.com/);
  assert.deepEqual(prompts, []);
  assert.equal(loop.isStopped, true);
  assert.ok(logs.some((entry) => entry.status === '확인 필요' && entry.reason === res.reason));
  assert.equal(statuses.at(-1).text, res.reason);
});

test('a scheduled run proceeds only within the separately approved allowRisky scope', async () => {
  const navigable = loopWith({
    isScheduled: true,
    confirmRiskyActions: resolveConfirmRiskyActions(undefined),
    allowRisky: true,
  });
  assert.deepEqual(
    await enforce(navigable, SHOP_URL, { action: 'navigate', url: 'https://pay.example.com/checkout' }),
    { status: 'allow' },
  );
  assert.equal(navigable.isStopped, false);

  const paymentClick = loopWith({
    isScheduled: true,
    confirmRiskyActions: resolveConfirmRiskyActions(undefined),
    allowRisky: true,
  });
  const res = await enforce(paymentClick, SHOP_URL, { action: 'click', ref: 2 }, PAY_BUTTON);
  assert.equal(res.status, 'needs_confirm');
  assert.equal(paymentClick.isStopped, true);
});
