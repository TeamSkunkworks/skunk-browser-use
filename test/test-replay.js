import assert from 'node:assert/strict';
import os from 'node:os';
import { after, describe, test } from 'node:test';
import { AgentLoop } from '../extension/agent/loop/agent-loop.js';
import { CdpController } from '../extension/agent/cdp/cdp-controller.js';
import { buildReplayScript, captureReplayStep, normalizeReplayPath, replayGuard, replayIdentity, replayInputSlots, replayScriptStoppedStep, resolveReplayAction } from '../extension/agent/replay.js';
import { MODEL_SCREEN_MAX_FRAMES_PER_RUN } from '../extension/agent/media/screen-capture.js';
import { SchedulerManager } from '../extension/schedule/scheduler.js';
import { createScheduledRunner } from '../extension/schedule/scheduled-runner.js';
import { supportActionExecution } from '../extension/shared/action-execution.js';

function harness({ ref = 1, duplicate = false, changed = false, fail = false, input = false, echoLabel = false, blank = false, finalObservation } = {}) {
  let completed = false;
  let value = '';
  let ended = 0;
  const actions = [];
  const queries = [];
  let modelShots = 0;
  let panelShots = 0;
  const tab = { id: 1, windowId: 1, url: 'https://example.com/task', title: 'Task' };
  globalThis.chrome = { tabs: { get: async () => tab, query: async () => [tab] } };
  const element = () => ({ ref, tag: input ? 'input' : 'button', role: input ? 'textbox' : 'button', type: input ? (input === 'text' ? 'text' : 'password') : undefined, ariaLabel: echoLabel && completed ? value : input ? (input === 'text' ? 'Query' : 'Password') : 'Confirm', text: input ? value : 'Confirm', value: input ? value : '', flags: input && input !== 'text' ? { isPassword: true } : {} });
  const cdp = {
    beginSession: async () => {},
    endSession: async () => { ended++; },
    takeSnapshot: async () => {
      if (completed && finalObservation === 'failed') throw new Error('Snapshot unavailable');
      if (completed && finalObservation === 'unknown') return { url: tab.url };
      return {
        url: tab.url,
        title: tab.title,
        visibleText: completed ? (blank ? '' : changed ? 'Unexpected result' : 'Complete') : 'Ready',
        interactiveElements: completed && !input ? [] : [element(), ...(duplicate ? [{ ...element(), ref: ref + 1 }] : [])],
        ...(completed && finalObservation === 'partial' ? { observationIncomplete: true } : {}),
      };
    },
    click: async (_tab, params) => { actions.push(params); completed = true; return fail ? { ok: false, reason: 'disabled' } : { ok: true }; },
    type: async (_tab, params) => { actions.push(params); value = input === 'text' ? params.text : `(filled, ${params.text.length} chars)`; completed = true; return { ok: true }; },
    runPageScript: async () => ({ ok: true, detail: 'Script complete' }),
    waitFor: async () => ({ ok: true }),
    captureModelShot: async () => { modelShots++; return 'YWJj'; },
    getModelShotInfo: () => ({ width: 100, height: 100 }),
    capturePanelShot: async () => { panelShots++; return 'YWJj'; },
  };
  const bridge = {
    queryAction: async (query) => { queries.push(query); return { success: true, action: { action: 'done', message: 'Model completed' } }; },
    stop() {},
  };
  const run = (options = {}) => new AgentLoop({ cdpController: cdp }).start({ goal: 'Complete task', targetTabId: 1, bridgeClient: bridge, vision: false, ...options });
  return { actions, queries, bridge, cdp, run, get ended() { return ended; }, get modelShots() { return modelShots; }, get panelShots() { return panelShots; } };
}

async function record(input = false, text = 'never-store-secret', options = {}) {
  const h = harness({ input, ...options });
  let step = 0;
  h.bridge.queryAction = async () => ({ success: true, action: step++ === 0 ? (input ? { action: 'type', ref: 1, text } : { action: 'click', ref: 1 }) : { action: 'done', message: 'Original answer' } });
  const result = await h.run();
  assert.equal(result.success, true);
  assert.ok(result.replayPath);
  return result.replayPath;
}

test('a document change during failed model capture discards the old snapshot', async () => {
  const h = harness();
  const url = 'https://example.com/task';
  let documentId = 'original';
  h.cdp.readMainDocument = async () => ({ id: documentId, url });
  h.cdp.takeSnapshot = async () => ({ url, visibleText: documentId, interactiveElements: [] });
  h.cdp.captureModelShot = async () => {
    documentId = 'replacement';
    throw new Error('Capture failed');
  };

  const result = await h.run({ confirmRiskyActions: true, scope: 'local-read', screenToModel: true });

  assert.equal(result.success, true);
  assert.deepEqual(h.queries.map((query) => query.snapshotText), ['replacement']);
});

for (const interruption of ['document change', 'pause']) {
  test(`${interruption} during capture does not commit a transient replay fingerprint`, async () => {
    const expected = await record();
    const h = harness();
    const takeSnapshot = h.cdp.takeSnapshot;
    let transient = true;
    let documentId = 'original';
    let interrupted = false;
    h.cdp.readMainDocument = async () => ({ id: documentId, url: 'https://example.com/task' });
    h.cdp.takeSnapshot = async () => {
      const snapshot = await takeSnapshot();
      if (h.actions.length && transient) snapshot.visibleText = 'Transient page';
      return snapshot;
    };
    const loop = new AgentLoop({
      cdpController: h.cdp,
      confirmRiskyActions: true,
      onPauseStateChange(state) {
        if (state === 'paused') queueMicrotask(() => loop.resume());
      },
    });
    loop.captureModelFrame = async () => {
      if (!h.actions.length || !transient) return undefined;
      transient = false;
      interrupted = true;
      if (interruption === 'pause') loop.pause();
      else documentId = 'replacement';
      return undefined;
    };
    const result = await loop.start({
      goal: 'Complete task',
      targetTabId: 1,
      bridgeClient: h.bridge,
      replayPath: expected,
      vision: false,
    });
    assert.equal(interrupted, true);
    assert.equal(result.success, true);
    assert.deepEqual(h.queries, []);
    assert.equal(h.actions.length, 1);
    assert.deepEqual(result.replayPath.steps, expected.steps);
    assert.equal(loop.history.some(({ action }) => action === 'replay'), false);
  });
}

test('a new user note skips the superseded done response in bridge support logs', async () => {
  const h = harness();
  const loop = new AgentLoop({ cdpController: h.cdp });
  const reports = [];
  h.bridge.reportActionExecution = (_runId, requestId, data) => {
    const supported = supportActionExecution(data);
    if (supported) reports.push({ requestId, ...supported });
  };
  h.bridge.queryAction = async (query) => {
    h.queries.push(query);
    if (h.queries.length === 1) {
      assert.equal(await loop.steer('Use the revised answer'), 'accepted');
      return { success: true, requestId: 'old', action: { action: 'done', message: 'Old answer' } };
    }
    return { success: true, requestId: 'new', action: { action: 'done', message: 'Revised answer' } };
  };

  const result = await loop.start({ goal: 'Complete task', targetTabId: 1, bridgeClient: h.bridge });
  assert.equal(result.success, true);
  assert.equal(h.queries.length, 2);
  assert.ok(reports.some(({ requestId, status, code }) => requestId === 'old' && status === 'skipped' && code === 'user_note'));
});

test('replay remaps refs and completes with no model request or stale answer', async () => {
  const replayPath = await record();
  const h = harness({ ref: 87 });
  const result = await h.run({ replayPath, scope: 'local-read', screenToModel: true, vision: true });
  assert.equal(result.success, true);
  assert.equal(h.actions[0].ref, 87);
  assert.equal(h.queries.length, 0);
  assert.equal(h.modelShots, 0);
  assert.ok(h.panelShots > 0);
  assert.notEqual(result.message, 'Original answer');
  assert.ok(h.ended > 0);
});

test('only an observed blank page verifies the final replay result', async () => {
  const replayPath = await record(false, undefined, { blank: true });
  const complete = harness({ blank: true });
  assert.equal((await complete.run({ replayPath })).success, true);
  assert.equal(complete.actions.length, 1);
  assert.deepEqual(complete.queries, []);

  for (const finalObservation of ['failed', 'partial', 'unknown']) {
    const h = harness({ blank: true, finalObservation });
    h.bridge.queryAction = async (query) => {
      h.queries.push(query);
      return { success: false, error: 'Model unavailable' };
    };
    const result = await h.run({ replayPath });
    assert.equal(result.success, false, finalObservation);
    assert.equal(h.actions.length, 1, finalObservation);
    assert.equal(h.queries.length, 1, finalObservation);
    assert.ok(h.queries[0].history.some((entry) => entry.action === 'replay' && entry.status === 'interrupted'), finalObservation);
  }
});

test('saved replay completes without a plan when preview is enabled', async () => {
  const replayPath = await record();
  const h = harness();
  const result = await h.run({
    replayPath,
    previewPlanBeforeRun: true,
    onConfirmPlan: () => assert.fail('Saved replay must not ask for approval'),
  });
  assert.equal(result.success, true);
  assert.equal(h.actions.length, 1);
  assert.deepEqual(h.queries, []);
});

test('model handoff plans from the replay result and requires approval before continuing', async () => {
  const replayPath = await record();
  for (const decision of ['approve', 'stop']) {
    const h = harness({ changed: true });
    const plan = { action: 'plan', goalSummary: 'Finish from the current page' };
    h.bridge.queryAction = async (query) => {
      h.queries.push(query);
      const action = query.planOnly
        ? plan
        : h.queries.length === 2 ? { action: 'click', ref: 1 } : { action: 'done', message: 'Done' };
      return { success: true, action };
    };
    const result = await h.run({
      replayPath,
      previewPlanBeforeRun: true,
      onConfirmPlan: async ({ goalSummary }) => {
        assert.equal(goalSummary, plan.goalSummary);
        assert.equal(h.actions.length, 1);
        assert.equal(h.queries.length, 1);
        return decision;
      },
    });
    const approved = decision === 'approve';
    assert.equal(result.success, approved);
    assert.equal(h.actions.length, approved ? 2 : 1);
    assert.deepEqual(h.queries.map((query) => query.planOnly), approved ? [true, undefined, undefined] : [true]);
    assert.equal(h.queries[0].snapshotText, 'Unexpected result');
    assert.ok(h.queries[0].history.some((entry) => entry.action === 'click'));
  }
});

test('ambiguous elements hand off before clicking', async () => {
  const replayPath = await record();
  const h = harness({ duplicate: true });
  const result = await h.run({ replayPath });
  assert.equal(result.success, true);
  assert.deepEqual(h.actions, []);
  assert.equal(h.queries.length, 1);
});

test('replay handoff retains the full frame budget and corrects the answer without resending the last frame', async () => {
  const replayPath = await record();
  const h = harness({ changed: true });
  const frameLimit = MODEL_SCREEN_MAX_FRAMES_PER_RUN;
  h.bridge.queryAction = async (query, { onSent }) => {
    h.queries.push(query);
    onSent?.();
    const action = query.resultSchemaError
      ? { action: 'done', message: '{"title":"Complete"}' }
      : h.queries.length < frameLimit
        ? { action: 'wait', text: 'Unexpected result' }
        : { action: 'done', message: '{}' };
    return { success: true, action };
  };
  const result = await h.run({
    replayPath,
    scope: 'local-read',
    screenToModel: true,
    maxUnchangedSteps: 0,
    resultSchema: { fields: { title: { type: 'string', required: true } } },
  });
  assert.equal(result.success, true, result.reason);
  assert.deepEqual(result.structured, { ok: true, value: { title: 'Complete' } });
  assert.equal(h.modelShots, frameLimit);
  assert.equal(h.queries.length, frameLimit + 1);
  assert.ok(h.queries.slice(0, frameLimit).every((query) => query.screenshot?.data === 'YWJj'));
  assert.ok(h.queries.at(-1).resultSchemaError);
  assert.equal(h.queries.at(-1).screenshot, undefined);
  assert.equal(h.queries.at(-1).screenMeta, undefined);
});

test('changed postcondition hands off without repeating completed action', async () => {
  const replayPath = await record();
  const h = harness({ changed: true });
  await h.run({ replayPath });
  assert.equal(h.actions.length, 1);
  assert.equal(h.queries.length, 1);
  assert.equal(h.queries[0].snapshotText, 'Unexpected result');
  assert.ok(h.queries[0].history.some((entry) => entry.action === 'click'));
});

test('failed replay action is attempted once and handed to model', async () => {
  const replayPath = await record();
  const h = harness({ fail: true });
  await h.run({ replayPath });
  assert.equal(h.actions.length, 1);
  assert.equal(h.queries.length, 1);
});

test('input recordings retain slots but neither secret nor masked value', async () => {
  const replayPath = await record(true);
  const serialized = JSON.stringify(replayPath);
  assert.equal(serialized.includes('never-store-secret'), false);
  assert.equal(serialized.includes('•••'), false);
  const slots = replayInputSlots(replayPath);
  assert.equal(slots.length, 1);
  const missing = harness({ input: true });
  await missing.run({ replayPath });
  assert.deepEqual(missing.actions, []);
  assert.equal(missing.queries.length, 1);
  const filled = harness({ input: true, ref: 15 });
  await filled.run({ replayPath, replayInputs: { [slots[0]]: 'runtime-only' } });
  assert.equal(filled.actions[0].text, 'runtime-only');
  assert.equal(filled.queries.length, 0);
  const masked = harness({ input: true });
  await masked.run({ replayPath, replayInputs: { [slots[0]]: '•••' } });
  assert.deepEqual(masked.actions, []);
  assert.equal(masked.queries.length, 1);
});

test('replay validates every input slot before the first saved action', async () => {
  const clickPath = await record();
  const inputPath = await record(true);
  const replayPath = normalizeReplayPath({
    version: 2,
    steps: [...clickPath.steps, ...inputPath.steps],
  });
  assert.ok(replayPath);

  for (const replayInputs of [{}, { input_1: '•••' }]) {
    const h = harness();
    await h.run({ replayPath, replayInputs });
    assert.deepEqual(h.actions, []);
    assert.equal(h.queries.length, 1);
    assert.ok(h.queries[0].history.some((entry) => entry.action === 'replay' && entry.status === 'interrupted'));
  }
});

test('scheduled shortcut defaults bind exact replay slots and avoid a model request', async () => {
  const replayPath = await record(true, 'recorded-only');
  const h = harness({ input: true, ref: 42 });
  let execution;
  const runner = createScheduledRunner({
    locks: null,
    submit: async (goal, options) => {
      assert.equal(goal, 'run scheduled-value');
      assert.deepEqual(options.replayPath, replayPath);
      assert.deepEqual(options.replayInputs, { input_1: 'scheduled-value' });
      execution = h.run({
        goal,
        isScheduled: true,
        replayPath: options.replayPath,
        replayInputs: options.replayInputs,
      });
      options.onAccepted();
      options.onStarted();
      return execution;
    },
  });
  const accepted = await new Promise((resolve) => runner.run({
    id: 'repeat',
    prompt: 'run {{input_1|scheduled-value}}',
    replayPath,
  }, resolve));
  assert.deepEqual(accepted, { accepted: true });
  const result = await execution;
  assert.equal(result.success, true);
  assert.ok(result.replayPath);
  assert.equal(h.actions[0].text, 'scheduled-value');
  assert.equal(h.queries.length, 0);
  assert.equal(JSON.stringify(result.replayPath).includes('scheduled-value'), false);
});

test('scheduled shortcuts skip replay when any template value is unmapped', async () => {
  const replayPath = await record(true, 'recorded-only');
  const h = harness({ input: true, ref: 42 });
  let execution;
  const runner = createScheduledRunner({
    locks: null,
    submit: async (goal, options) => {
      assert.equal(goal, 'run scheduled-value other-value');
      assert.equal(options.replayPath, undefined);
      assert.equal(options.replayInputs, undefined);
      execution = h.run({
        goal,
        isScheduled: true,
        replayPath: options.replayPath,
        replayInputs: options.replayInputs,
      });
      options.onAccepted();
      options.onStarted();
      return execution;
    },
  });
  const accepted = await new Promise((resolve) => runner.run({
    id: 'repeat',
    prompt: 'run {{input_1|scheduled-value}} {{recipient|other-value}}',
    replayPath,
  }, resolve));
  assert.deepEqual(accepted, { accepted: true });
  const result = await execution;
  assert.equal(result.success, true);
  assert.deepEqual(h.actions, []);
  assert.equal(h.queries.length, 1);
});

test('ordinary inputs replay different values without a model request', async () => {
  const replayPath = await record('text', 'hello');
  const h = harness({ input: 'text', ref: 42 });
  const result = await h.run({ replayPath, replayInputs: { input_1: 'world-wide' } });
  assert.equal(result.success, true);
  assert.equal(h.actions[0].text, 'world-wide');
  assert.equal(h.queries.length, 0);
});

test('short inputs are not mistaken for digest, slot, or JSON syntax', async () => {
  for (const text of ['1', '"']) {
    const replayPath = await record('text', text);
    const h = harness({ input: 'text' });
    await h.run({ replayPath, replayInputs: { input_1: 'different' } });
    assert.equal(h.actions[0].text, 'different');
    assert.equal(h.queries.length, 0);
  }
});

test('input echoed in later target metadata still prevents saving', async () => {
  const h = harness({ input: 'text', echoLabel: true });
  let step = 0;
  h.bridge.queryAction = async () => ({ success: true, action: [
    { action: 'type', ref: 1, text: 'private-query' },
    { action: 'click', ref: 1 },
    { action: 'done', message: 'Finished' },
  ][step++] });
  const result = await h.run();
  assert.equal(result.success, true);
  assert.equal(result.replayPath, null);
});

test('invalid or unsupported path never executes a saved action', async () => {
  assert.equal(normalizeReplayPath({ version: 999, steps: [] }), null);
  const h = harness();
  await h.run({ replayPath: { version: 999, steps: [{ action: { action: 'click', ref: 1 } }] } });
  assert.deepEqual(h.actions, []);
  assert.equal(h.queries.length, 1);
});

test('unsupported actions invalidate the whole recording instead of saving a suffix', async () => {
  const h = harness();
  let step = 0;
  h.bridge.queryAction = async () => ({ success: true, action: [
    { action: 'javascript', code: 'document.title' },
    { action: 'click', ref: 1 },
    { action: 'done', message: 'Finished' },
  ][step++] });
  const result = await h.run();
  assert.equal(result.success, true);
  assert.equal(result.replayPath, null);
});

test('shortcut edits invalidate a replay recorded for another goal', async () => {
  const replayPath = await record();
  const store = {};
  globalThis.chrome = { storage: { local: {
    get: async () => structuredClone(store),
    set: async (value) => Object.assign(store, structuredClone(value)),
  } } };
  const scheduler = new SchedulerManager();
  const [saved] = await scheduler.saveShortcut({ command: '/replay', prompt: 'Original goal', replayPath });
  assert.deepEqual(saved.replayPath, replayPath);
  const [renamed] = await scheduler.saveShortcut({ id: saved.id, command: '/renamed', prompt: saved.prompt });
  assert.deepEqual(renamed.replayPath, replayPath);
  const [changed] = await scheduler.saveShortcut({ id: saved.id, command: '/renamed', prompt: 'Different goal' });
  assert.equal(changed.replayPath, undefined);
});

test('buildReplayScript returns null for missing or invalid paths', () => {
  assert.equal(buildReplayScript(null), null);
  assert.equal(buildReplayScript({ version: 999, steps: [] }), null);
  assert.equal(buildReplayScript({ version: 2, steps: [] }), null);
});

test('buildReplayScript emits an action scaffold with input parameters and no automatic test', async () => {
  const clickOnlyScript = buildReplayScript(await record());
  assert.ok(clickOnlyScript.includes('export async function replayActions(page) {'));
  assert.ok(clickOnlyScript.includes('await page.goto("https://example.com/task");'));
  assert.ok(clickOnlyScript.includes('await page.getByRole("button", { name: "Confirm", exact: true }).click();'));
  assert.equal(clickOnlyScript.includes("import { test } from '@playwright/test';"), false);
  assert.equal(clickOnlyScript.includes("test('replay'"), false);

  const guard = { url: 'https://example.com/start', digest: 'a'.repeat(64) };
  const target = (role, name) => ({ role, name, label: '', region: '["",null]', type: '', href: '' });
  const script = buildReplayScript({
    version: 2,
    steps: [
      { before: guard, after: { url: 'https://example.com/next', digest: 'b'.repeat(64) }, action: { action: 'navigate', url: 'https://example.com/next' }, target: null },
      { before: { url: 'https://example.com/next', digest: 'b'.repeat(64) }, after: guard, action: { action: 'click' }, target: target('button', 'Submit') },
      { before: guard, after: guard, action: { action: 'double_click' }, target: target('button', 'Open') },
      { before: guard, after: guard, action: { action: 'right_click' }, target: target('link', 'Options') },
      { before: guard, after: guard, action: { action: 'hover' }, target: target('menuitem', 'More') },
      { before: guard, after: guard, action: { action: 'type', inputSlot: 'input_1', append: false, press_enter: false }, target: target('textbox', 'Email') },
      { before: guard, after: guard, action: { action: 'type', inputSlot: 'input_2', append: true, press_enter: true }, target: target('textbox', 'Query') },
    ],
  });
  const lines = script.split('\n');
  assert.match(lines[0], /^\/\/ .*쿼리·해시.*batch.*javascript.*지문/);
  assert.match(lines[1], /^\/\/ .*통과를 보장하지 않/);
  assert.ok(script.includes('export async function replayActions(page, inputs = {}) {'));
  assert.ok(script.includes('  const input_1 = inputs?.["input_1"];'));
  assert.ok(script.includes('  const input_2 = inputs?.["input_2"];'));
  assert.ok(script.includes('  await page.goto("https://example.com/next");'));
  assert.ok(script.includes('  await page.getByRole("button", { name: "Submit", exact: true }).click();'));
  assert.ok(script.includes('  await page.getByRole("button", { name: "Open", exact: true }).dblclick();'));
  assert.ok(script.includes('  await page.getByRole("link", { name: "Options", exact: true }).click({ button: \'right\' });'));
  assert.ok(script.includes('  await page.getByRole("menuitem", { name: "More", exact: true }).hover();'));
  assert.ok(script.includes('  await page.getByRole("textbox", { name: "Email", exact: true }).fill(input_1);'));
  assert.equal(script.includes("import { test } from '@playwright/test';"), false);
  assert.equal(script.includes("test('replay'"), false);

  const { replayActions } = await import(`data:text/javascript;base64,${Buffer.from(script).toString('base64')}`);
  const calls = [];
  const page = { goto: async (url) => calls.push(url) };
  await assert.rejects(replayActions(page, { input_1: 'provided' }), /input_2.*missing or invalid/);
  assert.deepEqual(calls, []);

  const recordedInput = await record('text', 'never-store-secret');
  const recordedScript = buildReplayScript(recordedInput);
  assert.ok(recordedScript.includes('export async function replayActions(page, inputs = {}) {'));
  assert.equal(recordedScript.includes('never-store-secret'), false);
  assert.equal(recordedScript.includes('•••'), false);
});

test('buildReplayScript rejects missing inputs before page actions and uses caller values', async () => {
  const script = buildReplayScript(await record('text', 'never-store-secret'));
  const { replayActions } = await import(`data:text/javascript;base64,${Buffer.from(script).toString('base64')}`);
  const calls = [];
  const page = {
    goto: async (url) => calls.push(['goto', url]),
    getByRole: (role, options) => ({
      fill: async (value) => calls.push(['fill', role, options.name, value]),
    }),
  };

  await assert.rejects(replayActions(page), /input_1.*missing or invalid/);
  await assert.rejects(replayActions(page, { input_1: '   ' }), /input_1.*missing or invalid/);
  await assert.rejects(replayActions(page, { input_1: '•••' }), /input_1.*missing or invalid/);
  assert.deepEqual(calls, []);

  await replayActions(page, { input_1: 'manual-value' });
  assert.deepEqual(calls, [
    ['goto', 'https://example.com/task'],
    ['fill', 'textbox', 'Query', 'manual-value'],
  ]);
  assert.equal(script.includes('never-store-secret'), false);
  assert.equal(script.includes('manual-value'), false);
});

function replayTarget(role, name, context) {
  return { role, name, label: '', region: JSON.stringify(['', context]), type: '', href: '' };
}

function replayStep(action, target, url = 'https://example.com/orders') {
  const guard = { url, digest: 'a'.repeat(64) };
  return { before: guard, after: guard, action, target };
}

let sharedBrowserPromise;

async function getSharedBrowser() {
  if (!sharedBrowserPromise) {
    sharedBrowserPromise = import('playwright')
      .then(({ chromium }) => chromium.launch({ headless: true }))
      .catch((err) => {
        sharedBrowserPromise = null;
        throw err;
      });
  }
  return sharedBrowserPromise;
}

after(async () => {
  const pending = sharedBrowserPromise;
  sharedBrowserPromise = null;
  if (!pending) return;
  const browser = await pending.catch(() => null);
  if (browser) await browser.close().catch(() => {});
});

async function withBrowserPage(run) {
  const browser = await getSharedBrowser();
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await run(page);
  } finally {
    await context.close();
  }
}

function clickPage(body) {
  return `<!doctype html><html><body>${body}<script>
    for (const button of document.querySelectorAll('button')) {
      button.addEventListener('click', () => { button.dataset.clicked = '1'; });
    }
  </script></body></html>`;
}

async function withOrdersPage(body, run) {
  await withBrowserPage(async (page) => {
    page.setDefaultTimeout(10000);
    await page.route('https://example.com/orders', (route) => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: clickPage(body),
    }));
    await run(page);
  });
}

async function clickedButtonIds(page) {
  return page.locator('button').evaluateAll((buttons) => buttons.filter((button) => button.dataset.clicked === '1').map((button) => button.id));
}

function replayScript(context) {
  return buildReplayScript({
    version: 2,
    steps: [replayStep({ action: 'click' }, replayTarget('button', '상세 보기', context))],
  });
}

async function loadReplay(script) {
  return import(`data:text/javascript;base64,${Buffer.from(script).toString('base64')}`);
}

test('buildReplayScript names an unscoped step and does not click it', async () => {
  const script = buildReplayScript({
    version: 2,
    steps: [replayStep({ action: 'click' }, replayTarget('button', '상세 보기', { kind: 'in', text: '' }))],
  });
  assert.match(script, /쿼리·해시/);
  assert.match(script, /통과를 보장하지 않/);
  assert.match(script, /Replay step 0 cannot be located unambiguously \(role: button, name: 상세 보기\)/);
  assert.equal(script.includes('getByRole'), false);
  assert.equal(script.includes('.click('), false);
  assert.equal(script.includes("import { test } from '@playwright/test';"), false);
  assert.equal(script.includes("test('replay'"), false);

  const { replayActions } = await import(`data:text/javascript;base64,${Buffer.from(script).toString('base64')}`);
  const calls = [];
  const page = { goto: async (url) => calls.push(url), getByRole: () => { throw new Error('ambiguous locator'); } };
  await assert.rejects(replayActions(page), /Replay step 0.*role: button.*name: 상세 보기/);
  assert.deepEqual(calls, ['https://example.com/orders']);
});

describe('playwright replay script execution', { concurrency: os.availableParallelism() >= 4 ? 2 : 1 }, () => {
test('buildReplayScript clicks only the recorded row when names repeat', async () => {
  const recorded = '주문 1001';
  const script = buildReplayScript({
    version: 2,
    steps: [replayStep({ action: 'click' }, replayTarget('button', '상세 보기', { kind: 'in', text: recorded, tail: '상세' }))],
  });
  assert.ok(script.includes('exact: true'));
  assert.ok(script.includes('주문\\\\s*1001'));
  assert.ok(script.includes('상세'));
  assert.equal(script.includes("import { test } from '@playwright/test';"), false);
  assert.equal(script.includes("test('replay'"), false);

  await withBrowserPage(async (page) => {
    await page.route('https://example.com/orders', (route) => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: `<table>
        <tr data-row="1002"><td>주문 1002</td><td><button type="button">상세 보기</button></td></tr>
        <tr data-row="1001"><td>주문 1001</td><td><button type="button">상세 보기</button></td></tr>
      </table>
      <script>
        for (const button of document.querySelectorAll('button')) {
          button.addEventListener('click', () => { button.dataset.clicked = '1'; });
        }
      </script>`,
    }));
    const { replayActions } = await import(`data:text/javascript;base64,${Buffer.from(script).toString('base64')}`);
    await replayActions(page);
    const clicked = await page.locator('tr').evaluateAll((rows) => rows.filter((row) => row.querySelector('button')?.dataset.clicked === '1').map((row) => row.dataset.row));
    assert.deepEqual(clicked, ['1001']);
  });
});

test('buildReplayScript matches an unscoped name exactly', async () => {
  const script = buildReplayScript({
    version: 2,
    steps: [replayStep({ action: 'click' }, replayTarget('button', '상세 보기', null))],
  });
  assert.match(script, /getByRole\("button", \{ name: "상세 보기", exact: true \}\)/);
  const { replayActions } = await import(`data:text/javascript;base64,${Buffer.from(script).toString('base64')}`);

  await Promise.all([
    withOrdersPage(`
      <button id="long" type="button">상세 보기 전체</button>
      <button id="exact" type="button">상세 보기</button>
    `, async (page) => {
      await replayActions(page);
      assert.deepEqual(await clickedButtonIds(page), ['exact']);
    }),
    withOrdersPage('<button id="long" type="button">상세 보기 전체</button>', async (page) => {
      await assert.rejects(replayActions(page), /상세 보기/);
      assert.deepEqual(await clickedButtonIds(page), []);
    }),
  ]);
});

test('buildReplayScript scopes a group by accessible name', async () => {
  const body = `
    <div role="group" aria-label="결제 수단"><button id="aria-btn" type="button">선택</button></div>
    <div role="group"><span>결제 수단</span><button id="text-btn" type="button">선택</button></div>
    <details open aria-label="결제 수단"><summary>결제 수단</summary><button id="details-btn" type="button">선택</button></details>
    <span id="ship-label">배송 옵션</span>
    <div role="group" aria-labelledby="ship-label"><button id="by-btn" type="button">적용</button></div>
    <div role="group"><span>배송 옵션</span><button id="by-decoy-btn" type="button">적용</button></div>
    <fieldset><legend>수령 방법</legend><button id="fs-btn" type="button">변경</button></fieldset>
    <div role="group"><span>수령 방법</span><button id="fs-decoy-btn" type="button">변경</button></div>
    <div role="radiogroup" aria-label="알림"><button id="radio-btn" type="button">켜기</button></div>
    <div role="group"><span>알림</span><button id="radio-decoy-btn" type="button">켜기</button></div>
  `;
  const cases = [
    ['결제 수단', '선택', 'aria-btn'],
    ['배송 옵션', '적용', 'by-btn'],
    ['수령 방법', '변경', 'fs-btn'],
    ['알림', '켜기', 'radio-btn'],
  ];
  await Promise.all(cases.map(async ([group, name, id]) => {
    const script = buildReplayScript({
      version: 2,
      steps: [replayStep({ action: 'click' }, replayTarget('button', name, { kind: 'group', text: group }))],
    });
    assert.ok(script.includes(`getByRole('group', { name: ${JSON.stringify(group)}, exact: true })`));
    assert.ok(script.includes(`getByRole('radiogroup', { name: ${JSON.stringify(group)}, exact: true })`));
    assert.equal(script.includes('hasText'), false);
    const { replayActions } = await import(`data:text/javascript;base64,${Buffer.from(script).toString('base64')}`);
    await withOrdersPage(body, async (page) => {
      await replayActions(page);
      assert.deepEqual(await clickedButtonIds(page), [id]);
    });
  }));
});

test('buildReplayScript appends at the end like the agent and preserves replacement', async () => {
  const cases = [
    { id: 'line-caret', field: '<input value="first last">', selection: [3, 3], text: ' tail', expected: 'first last tail', pressEnter: true },
    { id: 'line-selection', field: '<input value="first last">', selection: [2, 5], text: ' tail', expected: 'first last tail' },
    { id: 'area-caret', field: '<textarea>first line\nlast line</textarea>', selection: [3, 3], text: '\nnew line', expected: 'first line\nlast line\nnew line' },
    { id: 'area-selection', field: '<textarea>first line\nlast line</textarea>', selection: [2, 5], text: '\nnew line', expected: 'first line\nlast line\nnew line' },
    { id: 'replacement', field: '<input value="first last">', selection: [2, 5], text: 'new value', expected: 'new value', append: false },
    { id: 'email', field: '<input type="email" value="user">', text: '@example.com', expected: 'user@example.com' },
    { id: 'number', field: '<input type="number" value="12">', role: 'spinbutton', text: '34', expected: '1234' },
    { id: 'range', field: '<input type="range" value="12" max="1000">', role: 'slider', text: '3', expected: '123' },
  ];
  const inputs = {};
  const steps = [];
  const fields = cases.map(({ id, field, role = 'textbox', text, append = true, pressEnter = false }, index) => {
    const slot = `input_${index + 1}`;
    inputs[slot] = text;
    steps.push(
      replayStep({ action: 'click' }, replayTarget('button', `Focus ${id}`, null)),
      replayStep({ action: 'type', inputSlot: slot, append, press_enter: pressEnter }, replayTarget(role, id, null)),
    );
    const control = field.replace(/^<\w+/, `$& id="${id}" aria-label="${id}" data-agy-ref="${index + 1}"`);
    return `<button type="button">Focus ${id}</button>${control}`;
  }).join('');
  const body = `${fields}<script>
    for (const [id, selection] of ${JSON.stringify(cases.map(({ id, selection }) => [id, selection]))}) {
      const field = document.getElementById(id);
      field.previousElementSibling.addEventListener('click', () => {
        field.focus();
        if (selection) field.setSelectionRange(...selection);
      });
      field.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') field.dataset.enterValue = field.value;
      });
    }
  </script>`;
  const { replayActions } = await loadReplay(buildReplayScript({ version: 2, steps }));
  await withOrdersPage(body, async (page) => {
    const readFields = () => page.locator('input, textarea').evaluateAll((fields) =>
      fields.map((field) => [field.value, field.dataset.enterValue ?? null]));
    await replayActions(page, inputs);
    const exported = await readFields();

    await page.goto(steps[0].before.url);
    const session = await page.context().newCDPSession(page);
    const controller = new CdpController();
    controller.withSession = (tabId, run) => run({ tabId });
    controller.sendCommand = (_target, method, params) => session.send(method, params);
    for (const [index, { id, selection, text, append = true, pressEnter = false }] of cases.entries()) {
      await page.getByRole('button', { name: `Focus ${id}`, exact: true }).click();
      if (selection) {
        const actual = await page.locator(`#${id}`).evaluate((field) => [field.selectionStart, field.selectionEnd]);
        assert.deepEqual(actual, selection, id);
      }
      const result = await controller.type(1, { ref: String(index + 1), text, append, press_enter: pressEnter });
      assert.equal(result.ok, true, `${id}: ${JSON.stringify(result)}`);
    }
    assert.deepEqual(exported, await readFields());
    assert.deepEqual(exported, cases.map(({ expected, pressEnter }) => [expected, pressEnter ? expected : null]));
  });
});

test('buildReplayScript does not treat a longer token as the recorded row', async () => {
  const recorded = '주문 1001';
  const script = replayScript({ kind: 'in', text: recorded, tail: '상세' });
  assert.match(script, /hasText: new RegExp\(/);
  assert.equal(script.includes(`hasText: ${JSON.stringify(recorded)}`), false);
  const { replayActions } = await loadReplay(script);

  await Promise.all([
    withOrdersPage(`
      <table>
        <tr><td>주문 10010</td><td><button id="longer" type="button">상세 보기</button></td></tr>
        <tr><td>주문 1001</td><td><button id="exact" type="button">상세 보기</button></td></tr>
      </table>
    `, async (page) => {
      await replayActions(page);
      assert.deepEqual(await clickedButtonIds(page), ['exact']);
    }),
    withOrdersPage('<table><tr><td>주문 10010</td><td><button id="longer" type="button">상세 보기</button></td></tr></table>', async (page) => {
      await assert.rejects(replayActions(page), /rows: 0/);
      assert.deepEqual(await clickedButtonIds(page), []);
    }),
  ]);
});

test('buildReplayScript keeps a following word on adjacent cells and escapes context text', async () => {
  const adjacent = replayScript({ kind: 'in', text: '주문 1001', tail: '상세' });
  const { replayActions } = await loadReplay(adjacent);
  const escaped = replayScript({ kind: 'in', text: 'C++ 1001', tail: '상세' });
  assert.ok(escaped.includes('C\\\\+\\\\+'));
  const { replayActions: replayEscaped } = await loadReplay(escaped);
  await Promise.all([
    withOrdersPage('<table><tr><td>주문 10010</td><td><button id="longer" type="button">상세 보기</button></td></tr><tr><td>주문 1001</td><td><button id="exact" type="button">상세 보기</button></td></tr></table>', async (page) => {
      await replayActions(page);
      assert.deepEqual(await clickedButtonIds(page), ['exact']);
    }),
    withOrdersPage(`
      <table>
        <tr><td>C++ 10010</td><td><button id="longer" type="button">상세 보기</button></td></tr>
        <tr><td>C++ 1001</td><td><button id="exact" type="button">상세 보기</button></td></tr>
      </table>
    `, async (page) => {
      await replayEscaped(page);
      assert.deepEqual(await clickedButtonIds(page), ['exact']);
    }),
  ]);
});

test('buildReplayScript does not click when the bounded row context is shared', async () => {
  const script = replayScript({ kind: 'in', text: '공통 메모' });
  const { replayActions } = await loadReplay(script);
  await withOrdersPage(`
    <table>
      <tr><td>공통 메모 하나</td><td><button id="one" type="button">상세 보기</button></td></tr>
      <tr><td>공통 메모 둘</td><td><button id="two" type="button">상세 보기</button></td></tr>
    </table>
  `, async (page) => {
    await assert.rejects(replayActions(page), /rows: 2/);
    assert.deepEqual(await clickedButtonIds(page), []);
  });
});

test('buildReplayScript does not click the only button when several rows share the context', async () => {
  const script = replayScript({ kind: 'in', text: '공통 메모' });
  assert.match(script, /await scope_0\.count\(\)/);
  const { replayActions } = await loadReplay(script);
  await withOrdersPage(`
    <table>
      <tr><td>공통 메모 하나</td></tr>
      <tr><td>공통 메모 둘</td><td><button id="two" type="button">상세 보기</button></td></tr>
    </table>
  `, async (page) => {
    await assert.rejects(replayActions(page), /rows: 2/);
    assert.deepEqual(await clickedButtonIds(page), []);
  });
});

test('buildReplayScript does not click the only button when several groups share the name', async () => {
  const script = buildReplayScript({
    version: 2,
    steps: [replayStep({ action: 'click' }, replayTarget('button', '선택', { kind: 'group', text: '결제 수단' }))],
  });
  assert.match(script, /await scope_0\.count\(\)/);
  const { replayActions } = await loadReplay(script);
  await withOrdersPage(`
    <div role="group" aria-label="결제 수단"></div>
    <div role="group" aria-label="결제 수단"><button id="only" type="button">선택</button></div>
    <fieldset><legend>결제 수단</legend><button id="fieldset" type="button">선택</button></fieldset>
  `, async (page) => {
    await assert.rejects(replayActions(page), /groups: 3/);
    assert.deepEqual(await clickedButtonIds(page), []);
  });
});

test('row context is clipped on a token boundary and records an adjacent word', async () => {
  const { getSnapshotScript } = await import('../extension/agent/snapshot/dom-snapshot.js');
  const long = '주문 1001 김철수 서울특별시 강남구 테헤란로 123 배송준비중';
  await withBrowserPage(async (page) => {
    await page.setContent(`<table><tr><td>${long}</td><td><button type="button">상세 보기</button></td></tr><tr><td>주문 2002</td><td><button type="button">상세 보기</button></td></tr></table>`);
    const snapshot = await page.evaluate((source) => eval(source), getSnapshotScript());
    const context = snapshot.interactiveElements.find((item) => item.context?.text?.startsWith('주문 1001'))?.context;
    assert.ok(context);
    assert.ok(context.text.length <= 30);
    assert.equal(long.startsWith(context.text), true);
    const next = long[context.text.length] || '';
    const word = (char) => /[\p{L}\p{N}_]/u.test(char || '');
    assert.equal(word(context.text.at(-1)) && word(next), false);
    assert.ok(context.tail?.startsWith('배송준비중'));
    assert.equal(context.idText ?? context.text, long.slice(0, 30));
    const script = replayScript(context);
    const { replayActions } = await loadReplay(script);
    const extended = `${context.text}9`;
    await Promise.all([
      withOrdersPage(`<table><tr><td>${long}</td><td><button id="exact" type="button">상세 보기</button></td></tr><tr><td>${extended}</td><td><button id="extended" type="button">상세 보기</button></td></tr></table>`, async (replayPage) => {
        replayPage.setDefaultTimeout(1000);
        await replayActions(replayPage);
        assert.deepEqual(await clickedButtonIds(replayPage), ['exact']);
      }),
      withOrdersPage(`<table><tr><td>${context.text} 배송완료</td><td><button id="other" type="button">상세 보기</button></td></tr></table>`, async (replayPage) => {
        await assert.rejects(replayActions(replayPage), /rows: 0/);
        assert.deepEqual(await clickedButtonIds(replayPage), []);
      }),
    ]);

    await page.setContent('<ul><li>카드 1234-5678<input id="card1" aria-label="카드번호" autocomplete="cc-number" value="1234-5678"></li><li>카드 1234-5678<input id="card2" aria-label="카드번호" autocomplete="cc-number" value="1234-5678"></li></ul>');
    const cards = await page.evaluate((source) => eval(source), getSnapshotScript());
    const cardContext = cards.interactiveElements.find((item) => item.ariaLabel === '카드번호')?.context;
    assert.deepEqual(cardContext, { kind: 'in', text: '카드', depth: 1 });
    assert.equal(replayScript(cardContext).includes('1234'), false);
  });
});

test('buildReplayScript does not click a clipped row context without a following word', async () => {
  const script = replayScript({ kind: 'in', text: '주문 1001 김철수 서울특별시 강남구 테헤란로 123', clipped: true });
  const { replayActions } = await loadReplay(script);
  await withOrdersPage(`
    <table>
      <tr><td>주문 1001 김철수 서울특별시 강남구 테헤란로 123 배송완료</td><td><button id="other" type="button">상세 보기</button></td></tr>
    </table>
  `, async (page) => {
    await assert.rejects(replayActions(page), /cannot be located unambiguously/);
    assert.deepEqual(await clickedButtonIds(page), []);
  });
});

test('buildReplayScript matches row context case-sensitively', async () => {
  const script = replayScript({ kind: 'in', text: '주문 abc123' });
  const { replayActions } = await loadReplay(script);
  await withOrdersPage(`
    <table>
      <tr><td>주문 ABC123</td><td><button id="upper" type="button">상세 보기</button></td></tr>
    </table>
  `, async (page) => {
    await assert.rejects(replayActions(page), /rows: 0/);
    assert.deepEqual(await clickedButtonIds(page), []);
  });
});

test('buildReplayScript waits for a late-rendered row before counting scopes', async () => {
  const script = replayScript({ kind: 'in', text: '주문 1001', tail: '상세' });
  assert.ok(script.includes("await scope_0.first().waitFor({ state: 'attached', timeout: 5000 })"));
  const { replayActions } = await loadReplay(script);
  await withOrdersPage(`
    <div id="rows"></div>
    <script>
      setTimeout(() => {
        document.getElementById('rows').innerHTML = '<table><tr><td>주문 1001</td><td><button id="late" type="button">상세 보기</button></td></tr></table>';
        for (const button of document.querySelectorAll('button')) button.addEventListener('click', () => { button.dataset.clicked = '1'; });
      }, 800);
    </script>
  `, async (page) => {
    await replayActions(page);
    assert.deepEqual(await clickedButtonIds(page), ['late']);
  });
});

test('buildReplayScript waits for a late-rendered target button', async () => {
  const script = replayScript({ kind: 'in', text: '주문 1001', tail: '상세' });
  assert.ok(script.includes("await target_0.first().waitFor({ state: 'attached', timeout: 5000 })"));
  const { replayActions } = await loadReplay(script);
  await withOrdersPage(`
    <table><tr><td>주문 1001</td><td id="cell"></td></tr></table>
    <script>
      setTimeout(() => {
        const button = document.createElement('button');
        button.id = 'late';
        button.type = 'button';
        button.textContent = '상세 보기';
        button.addEventListener('click', () => { button.dataset.clicked = '1'; });
        document.getElementById('cell').appendChild(button);
      }, 800);
    </script>
  `, async (page) => {
    await replayActions(page);
    assert.deepEqual(await clickedButtonIds(page), ['late']);
  });
});

test('buildReplayScript counts only the row scope at the recorded depth', async () => {
  const script = replayScript({ kind: 'in', text: '주문 1001', tail: '상세', depth: 2 });
  assert.ok(script.includes('depth === 2'));
  assert.equal(script.includes('hasNot:'), false);
  const { replayActions } = await loadReplay(script);
  const outerScript = replayScript({ kind: 'in', text: '주문 1001', tail: '상세', depth: 1 });
  const { replayActions: replayOuter } = await loadReplay(outerScript);
  await Promise.all([
    withOrdersPage(`
      <article><ul>
        <li>주문 1001 <button id="one" type="button">상세 보기</button></li>
        <li>주문 1002 <button id="two" type="button">상세 보기</button></li>
      </ul></article>
    `, async (page) => {
      await replayActions(page);
      assert.deepEqual(await clickedButtonIds(page), ['one']);
    }),
    withOrdersPage(`
      <article><button id="outer" type="button">상세 보기</button><ul>
        <li>주문 1001 <button id="inner" type="button">상세 보기</button></li>
      </ul></article>
    `, async (page) => {
      await replayOuter(page);
      assert.deepEqual(await clickedButtonIds(page), ['outer']);
    }),
  ]);
});

test('buildReplayScript counts only the group scope at the recorded depth', async () => {
  const script = buildReplayScript({
    version: 2,
    steps: [replayStep({ action: 'click' }, replayTarget('button', '선택', { kind: 'group', text: '결제 수단', depth: 2 }))],
  });
  const { replayActions } = await loadReplay(script);
  const outerScript = buildReplayScript({
    version: 2,
    steps: [replayStep({ action: 'click' }, replayTarget('button', '선택', { kind: 'group', text: '결제 수단', depth: 1 }))],
  });
  const { replayActions: replayOuter } = await loadReplay(outerScript);
  const body = `
    <div role="group" aria-label="결제 수단">
      <button id="outer" type="button">선택</button>
      <div role="group" aria-label="결제 수단"><button id="inner" type="button">선택</button></div>
    </div>
  `;
  await Promise.all([
    withOrdersPage(body, async (page) => {
      await replayActions(page);
      assert.deepEqual(await clickedButtonIds(page), ['inner']);
    }),
    withOrdersPage(body, async (page) => {
      await replayOuter(page);
      assert.deepEqual(await clickedButtonIds(page), ['outer']);
    }),
  ]);
});

test('group context keeps a name longer than 30 characters intact', async () => {
  const { getSnapshotScript } = await import('../extension/agent/snapshot/dom-snapshot.js');
  const longName = '아주 긴 그룹 이름 결제 수단 선택 영역 문구입니다 추가 설명';
  await withBrowserPage(async (page) => {
    await page.setContent(`
      <div role="group" aria-label="${longName}"><button type="button">선택</button></div>
      <div role="group" aria-label="다른 그룹"><button type="button">선택</button></div>
    `);
    const snapshot = await page.evaluate((source) => eval(source), getSnapshotScript());
    const context = snapshot.interactiveElements.find((item) => item.context?.text?.startsWith('아주 긴'))?.context;
    assert.deepEqual(context, { kind: 'group', text: longName, depth: 1 });
    const script = buildReplayScript({
      version: 2,
      steps: [replayStep({ action: 'click' }, replayTarget('button', '선택', context))],
    });
    const { replayActions } = await loadReplay(script);
    await withOrdersPage(`
      <div role="group" aria-label="${longName}"><button id="long" type="button">선택</button></div>
      <div role="group" aria-label="다른 그룹"><button id="other" type="button">선택</button></div>
    `, async (replayPage) => {
      await replayActions(replayPage);
      assert.deepEqual(await clickedButtonIds(replayPage), ['long']);
    });
  });
});

test('fieldset group context prefers aria-labelledby and aria-label over legend', async () => {
  const { getSnapshotScript } = await import('../extension/agent/snapshot/dom-snapshot.js');
  const body = `
    <form>
      <fieldset aria-label="배송 정보">
        <legend>결제 수단</legend>
        <button id="recorded" type="button">선택</button>
      </fieldset>
    </form>
    <fieldset>
      <legend>결제 수단</legend>
      <button id="decoy" type="button">선택</button>
    </fieldset>
    <span id="ship-method-label">수령 방법</span>
    <fieldset aria-labelledby="ship-method-label" aria-label="배송 옵션">
      <legend>결제 수단</legend>
      <button id="labelledby-btn" type="button">적용</button>
    </fieldset>
    <button id="plain-btn" type="button">적용</button>
  `;
  await withBrowserPage(async (page) => {
    await page.setContent(body);
    const snapshot = await page.evaluate((source) => eval(source), getSnapshotScript());
    const contextOfText = (text) => snapshot.interactiveElements.find((item) => item.context?.text === text)?.context;
    assert.deepEqual(contextOfText('배송 정보'), { kind: 'group', text: '배송 정보', depth: 1 });
    assert.deepEqual(contextOfText('수령 방법'), { kind: 'group', text: '수령 방법', depth: 1 });
    assert.deepEqual(contextOfText('결제 수단'), { kind: 'group', text: '결제 수단', depth: 1 });
    await Promise.all([['선택', '배송 정보', 'recorded'], ['적용', '수령 방법', 'labelledby-btn']].map(async ([name, text, id]) => {
      const script = buildReplayScript({
        version: 2,
        steps: [replayStep({ action: 'click' }, replayTarget('button', name, contextOfText(text)))],
      });
      const { replayActions } = await loadReplay(script);
      await withOrdersPage(body, async (replayPage) => {
        await replayActions(replayPage);
        assert.deepEqual(await clickedButtonIds(replayPage), [id]);
      });
    }));
  });
});

test('buildReplayScript does not search by a clipped group name', async () => {
  const script = buildReplayScript({
    version: 2,
    steps: [replayStep({ action: 'click' }, replayTarget('button', '선택', { kind: 'group', text: '아주 긴 그룹 이름', clipped: true }))],
  });
  assert.match(script, /Replay step 0 cannot be located unambiguously \(role: button, name: 선택\)/);
  assert.equal(script.includes("getByRole('group'"), false);
  assert.equal(script.includes('.click('), false);
  const { replayActions } = await loadReplay(script);
  const calls = [];
  const page = { goto: async (url) => calls.push(url) };
  await assert.rejects(replayActions(page), /Replay step 0.*role: button.*name: 선택/);
  assert.deepEqual(calls, ['https://example.com/orders']);
});

test('group context is clipped below the saved region limit', async () => {
  const { getSnapshotScript } = await import('../extension/agent/snapshot/dom-snapshot.js');
  await withBrowserPage(async (page) => {
    await page.setContent(`
      <div role="dialog" aria-label="${'나'.repeat(40)}">
        <div role="group" aria-label="${'가'.repeat(900)}"><button type="button">선택</button></div>
      </div>
      <div role="group" aria-label="다른 그룹"><button type="button">선택</button></div>
    `);
    const snapshot = await page.evaluate((source) => eval(source), getSnapshotScript());
    const element = snapshot.interactiveElements.find((item) => item.context?.text?.startsWith('가'));
    assert.ok(element);
    assert.equal(element.context.text.length, 850);
    assert.equal(element.context.clipped, true);
    const target = replayIdentity(element);
    assert.ok(target.region.length <= 1000);
    const script = buildReplayScript({
      version: 2,
      steps: [replayStep({ action: 'click' }, target)],
    });
    assert.ok(script);
    assert.match(script, /cannot be located unambiguously/);
  });
});

test('row context records the word before the text when the button comes first', async () => {
  const { getSnapshotScript } = await import('../extension/agent/snapshot/dom-snapshot.js');
  await withBrowserPage(async (page) => {
    await page.setContent(`
      <ul>
        <li><button type="button">상세 보기</button> 주문 1001 배송준비</li>
        <li><button type="button">상세 보기</button> 주문 1002 배송준비</li>
      </ul>
    `);
    const snapshot = await page.evaluate((source) => eval(source), getSnapshotScript());
    const context = snapshot.interactiveElements.find((item) => item.context?.text?.startsWith('주문 1001'))?.context;
    assert.ok(context);
    assert.equal(context.head, '보기');
    const script = replayScript(context);
    const { replayActions } = await loadReplay(script);
    await Promise.all([
      withOrdersPage(`
        <ul>
          <li><button id="one" type="button">상세 보기</button> 주문 1001 배송준비</li>
          <li><button id="two" type="button">상세 보기</button> 주문 1002 배송준비</li>
        </ul>
      `, async (replayPage) => {
        await replayActions(replayPage);
        assert.deepEqual(await clickedButtonIds(replayPage), ['one']);
      }),
      withOrdersPage('<ul><li><button id="wrong" type="button">상세 삭제</button> 주문 1001 배송준비</li></ul>', async (replayPage) => {
        await assert.rejects(replayActions(replayPage), /rows: 0/);
        assert.deepEqual(await clickedButtonIds(replayPage), []);
      }),
    ]);
  });
});

test('buildReplayScript drops masked head and tail tokens instead of discarding the path', async () => {
  const rows = `
    <table>
      <tr><td>주문 1002</td><td><button id="two" type="button">상세 보기</button></td></tr>
      <tr><td>주문 1001</td><td><button id="one" type="button">상세 보기</button></td></tr>
    </table>
  `;
  const maskedHead = replayScript({ kind: 'in', text: '주문 1001', head: '(filled, 3 chars)', tail: '상세' });
  assert.ok(maskedHead);
  assert.equal(maskedHead.includes('(filled,'), false);
  const { replayActions } = await loadReplay(maskedHead);
  const maskedTail = replayScript({ kind: 'in', text: '주문 1001', tail: '(filled, 2 chars)' });
  assert.ok(maskedTail);
  const { replayActions: replayMaskedTail } = await loadReplay(maskedTail);
  await Promise.all([
    withOrdersPage(rows, async (page) => {
      await replayActions(page);
      assert.deepEqual(await clickedButtonIds(page), ['one']);
    }),
    withOrdersPage(`
      <table>
        <tr><td>주문 1002 배송준비</td><td><button id="two" type="button">상세 보기</button></td></tr>
        <tr><td>주문 1001 배송준비</td><td><button id="one" type="button">상세 보기</button></td></tr>
      </table>
    `, async (page) => {
      await replayMaskedTail(page);
      assert.deepEqual(await clickedButtonIds(page), ['one']);
    }),
  ]);

  const clipped = replayScript({ kind: 'in', text: '주문 1001 김철수 서울특별시 강남구 테헤란로 123', clipped: true, tail: '•••' });
  assert.ok(clipped);
  assert.equal(clipped.includes('.click('), false);
  const { replayActions: replayClipped } = await loadReplay(clipped);
  await assert.rejects(replayClipped({ goto: async () => {} }), /cannot be located unambiguously/);
});

test('row context with a first token longer than 30 characters is recorded as clipped and not clicked', async () => {
  const { getSnapshotScript } = await import('../extension/agent/snapshot/dom-snapshot.js');
  await withBrowserPage(async (page) => {
    await page.setContent(`<ul><li>${'가'.repeat(40)} <button type="button">상세 보기</button></li><li>${'나'.repeat(40)} <button type="button">상세 보기</button></li></ul>`);
    const snapshot = await page.evaluate((source) => eval(source), getSnapshotScript());
    const contexts = snapshot.interactiveElements.map((item) => item.context);
    assert.equal(contexts.length, 2);
    assert.deepEqual(contexts[0], { kind: 'in', text: '', clipped: true, depth: 1, idText: '가'.repeat(30) });
    assert.deepEqual(contexts[1], { kind: 'in', text: '', clipped: true, depth: 1, idText: '나'.repeat(30) });

    const script = replayScript(contexts[0]);
    assert.ok(script);
    assert.equal(script.includes('.click('), false);
    const { replayActions } = await loadReplay(script);
    await withOrdersPage(`<ul><li>${'가'.repeat(40)} <button id="one" type="button">상세 보기</button></li></ul>`, async (replayPage) => {
      await assert.rejects(replayActions(replayPage), /cannot be located unambiguously/);
      assert.deepEqual(await clickedButtonIds(replayPage), []);
    });
  });
});

test('saved replay matches a legacy context without scaffold-only fields', async () => {
  const legacyRowText = `${'가'.repeat(20)} ${'나'.repeat(9)}`;
  const freshRowContext = { kind: 'in', text: '가'.repeat(20), depth: 2, head: '보기', tail: '다', idText: legacyRowText };
  const element = (ref, context) => ({ ref, role: 'button', text: '상세 보기', context, region: '', type: '', flags: {} });
  const legacyTarget = { role: 'button', name: '상세 보기', label: '', region: JSON.stringify(['', { kind: 'in', text: legacyRowText }]), type: '', href: '' };
  const snapshot = { url: 'https://example.com/orders', visibleText: '주문', interactiveElements: [element(7, freshRowContext)] };
  assert.deepEqual(resolveReplayAction({ action: { action: 'click' }, target: legacyTarget }, snapshot), { action: 'click', ref: 7 });

  const legacySnapshot = { ...snapshot, interactiveElements: [element(7, { kind: 'in', text: legacyRowText })] };
  assert.deepEqual(await replayGuard(snapshot), await replayGuard(legacySnapshot));

  const duplicate = { ...snapshot, interactiveElements: [element(7, freshRowContext), element(8, { ...freshRowContext, depth: 1 })] };
  assert.equal(resolveReplayAction({ action: { action: 'click' }, target: legacyTarget }, duplicate), null);

  const groupName = '가'.repeat(36);
  const groupTarget = { ...legacyTarget, name: '선택', region: JSON.stringify(['', { kind: 'group', text: groupName.slice(0, 30) }]) };
  const groupElement = { ref: 9, role: 'button', text: '선택', context: { kind: 'group', text: groupName, depth: 1 }, region: '', type: '', flags: {} };
  assert.deepEqual(resolveReplayAction({ action: { action: 'click' }, target: groupTarget }, { interactiveElements: [groupElement] }), { action: 'click', ref: 9 });
  const groupSnapshot = { url: snapshot.url, visibleText: '주문', interactiveElements: [groupElement] };
  const legacyGroupSnapshot = { ...groupSnapshot, interactiveElements: [{ ...groupElement, context: { kind: 'group', text: groupName.slice(0, 30) } }] };
  assert.deepEqual(await replayGuard(groupSnapshot), await replayGuard(legacyGroupSnapshot));
});

test('row and group contexts record nested scope depth', async () => {
  const { getSnapshotScript } = await import('../extension/agent/snapshot/dom-snapshot.js');
  await withBrowserPage(async (page) => {
    await page.setContent(`<article><button type="button">상세 보기</button><ul><li>주문 1001 <button type="button">상세 보기</button></li></ul></article>`);
    let snapshot = await page.evaluate((source) => eval(source), getSnapshotScript());
    assert.deepEqual(snapshot.interactiveElements.map((item) => item.context?.depth), [1, 2]);

    await page.setContent(`<div role="group" aria-label="결제 수단"><button type="button">선택</button><div role="group" aria-label="결제 수단"><button type="button">선택</button></div></div>`);
    snapshot = await page.evaluate((source) => eval(source), getSnapshotScript());
    assert.deepEqual(snapshot.interactiveElements.map((item) => item.context?.depth), [1, 2]);
  });
});

test('buildReplayScript does not click when a duplicate row arrives late', async () => {
  const script = replayScript({ kind: 'in', text: '주문 1001', tail: '상세' });
  const { replayActions } = await loadReplay(script);
  await withOrdersPage(`
    <table><tr><td>주문 1001</td><td><button id="first" type="button">상세 보기</button></td></tr></table>
    <script>
      setTimeout(() => {
        const row = document.createElement('tr');
        row.innerHTML = '<td>주문 1001</td><td><button id="late" type="button">상세 보기</button></td>';
        document.querySelector('table').appendChild(row);
        const button = row.querySelector('button');
        button.addEventListener('click', () => { button.dataset.clicked = '1'; });
      }, 1500);
    </script>
  `, async (page) => {
    await assert.rejects(replayActions(page), /rows: 2/);
    assert.deepEqual(await clickedButtonIds(page), []);
  });
});

test('buildReplayScript does not click when a duplicate target arrives late', async () => {
  const script = replayScript({ kind: 'in', text: '주문 1001', tail: '상세' });
  const { replayActions } = await loadReplay(script);
  await withOrdersPage(`
    <table><tr><td>주문 1001</td><td id="cell"><button id="first" type="button">상세 보기</button></td></tr></table>
    <script>
      setTimeout(() => {
        const button = document.createElement('button');
        button.id = 'late';
        button.type = 'button';
        button.textContent = '상세 보기';
        button.addEventListener('click', () => { button.dataset.clicked = '1'; });
        document.getElementById('cell').appendChild(button);
      }, 1500);
    </script>
  `, async (page) => {
    await assert.rejects(replayActions(page), /cannot be located unambiguously/);
    assert.deepEqual(await clickedButtonIds(page), []);
  });
});
});

test('captureReplayStep rejects targets that differ only in scaffold-only context fields', () => {
  const element = (ref, context) => ({ ref, role: 'button', text: '상세 보기', context, region: '', type: '', flags: {} });
  const tailSnapshot = { interactiveElements: [
    element(1, { kind: 'in', text: '주문 1001', tail: '상세', depth: 1 }),
    element(2, { kind: 'in', text: '주문 1001', tail: '배송', depth: 1 }),
  ] };
  assert.equal(captureReplayStep(tailSnapshot, { action: 'click', ref: 1 }, 0), null);
  const depthSnapshot = { interactiveElements: [
    element(1, { kind: 'in', text: '주문 1001', depth: 1 }),
    element(2, { kind: 'in', text: '주문 1001', depth: 2 }),
  ] };
  assert.equal(captureReplayStep(depthSnapshot, { action: 'click', ref: 1 }, 0), null);
  const uniqueSnapshot = { interactiveElements: [element(1, { kind: 'in', text: '주문 1001', tail: '상세' })] };
  assert.ok(captureReplayStep(uniqueSnapshot, { action: 'click', ref: 1 }, 0));
});

test('saved replay does not match a legacy fieldset legend context after the aria name takes over', () => {
  const element = (ref, context) => ({ ref, role: 'button', text: '선택', context, region: '', type: '', flags: {} });
  const legacyTarget = { role: 'button', name: '선택', label: '', region: JSON.stringify(['', { kind: 'group', text: '결제 수단' }]), type: '', href: '' };
  const snapshot = { interactiveElements: [element(7, { kind: 'group', text: '배송 정보', depth: 1 })] };
  assert.equal(resolveReplayAction({ action: { action: 'click' }, target: legacyTarget }, snapshot), null);
  const freshTarget = { ...legacyTarget, region: JSON.stringify(['', { kind: 'group', text: '배송 정보' }]) };
  assert.deepEqual(resolveReplayAction({ action: { action: 'click' }, target: freshTarget }, snapshot), { action: 'click', ref: 7 });
});

test('buildReplayScript names the stopped step at the top and exposes it for save warnings', () => {
  const path = {
    version: 2,
    steps: [
      replayStep({ action: 'click' }, replayTarget('button', '확인', null)),
      replayStep({ action: 'click' }, replayTarget('button', '상세 보기', { kind: 'in', text: '' })),
      replayStep({ action: 'click' }, replayTarget('button', '다음 버튼', null)),
    ],
  };
  assert.deepEqual(replayScriptStoppedStep(path), { step: 1, role: 'button', name: '상세 보기' });
  const script = buildReplayScript(path);
  assert.ok(script);
  assert.match(script.split('\n')[2], /Replay step 1에서 멈춥니다\(role: button, name: 상세 보기\)\. 이후 단계는 포함되지 않았습니다\./);
  assert.ok(script.includes('확인'));
  assert.equal(script.includes('다음 버튼'), false);
  assert.equal(replayScriptStoppedStep({ version: 2, steps: [replayStep({ action: 'click' }, replayTarget('button', '확인', null))] }), null);
  assert.equal(buildReplayScript({ version: 2, steps: [replayStep({ action: 'click' }, replayTarget('button', '확인', null))] }).includes('멈춥니다'), false);
});

test('buildReplayScript replaces line separators in the stopped step header so the file imports', async () => {
  const path = {
    version: 2,
    steps: [
      replayStep({ action: 'click' }, replayTarget('button', '확인', null)),
      replayStep({ action: 'click' }, replayTarget('but\u2028\u2029ton', '상세\u2028\u2029보기', { kind: 'in', text: '' })),
    ],
  };
  const script = buildReplayScript(path);
  assert.ok(script);
  const header = script.split('\n')[2];
  assert.equal(header.includes('\u2028'), false);
  assert.equal(header.includes('\u2029'), false);
  assert.match(header, /Replay step 1에서 멈춥니다\(role: but ton, name: 상세 보기\)\. 이후 단계는 포함되지 않았습니다\./);
  const { replayActions } = await import(`data:text/javascript;base64,${Buffer.from(script).toString('base64')}`);
  assert.equal(typeof replayActions, 'function');
});

test('cross-origin frame session elements are excluded from replay identity and stop script export with a warning', async () => {
  const frameElement = { ref: 10, tag: 'button', role: 'button', text: 'Pay', sessionId: 'oopif-session-1' };
  const topElement = { ref: 11, tag: 'button', role: 'button', text: 'Pay' };
  assert.equal(replayIdentity(frameElement), null);
  assert.ok(replayIdentity(topElement));
  const captured = captureReplayStep({ url: 'https://example.com/pay', interactiveElements: [frameElement] }, { action: 'click', ref: 10 }, 0);
  assert.ok(captured);
  assert.equal(captured.target.frame, true);
  assert.equal(captured.target.role, 'button');
  assert.equal(captured.target.name, 'Pay');
  const topTarget = replayIdentity(topElement);
  assert.equal(resolveReplayAction({ action: { action: 'click' }, target: topTarget }, { interactiveElements: [frameElement] }), null);
  assert.equal(resolveReplayAction(captured, { interactiveElements: [frameElement] }), null);
  assert.equal(resolveReplayAction(captured, { interactiveElements: [topElement] }), null);

  const framePath = { version: 2, steps: [replayStep(captured.action, captured.target)] };
  assert.equal(normalizeReplayPath(framePath)?.steps[0].target.frame, true);
  assert.equal(normalizeReplayPath({ version: 2, steps: [replayStep(captured.action, { ...captured.target, frame: 'yes' })] }), null);
  assert.deepEqual(replayScriptStoppedStep(framePath), { step: 0, role: 'button', name: 'Pay' });
  const script = buildReplayScript(framePath);
  assert.ok(script);
  assert.match(script.split('\n')[2], /Replay step 0에서 멈춥니다\(role: button, name: Pay\)\. 이후 단계는 포함되지 않았습니다\./);
  assert.equal(script.includes('getByRole'), false);
  assert.equal(script.includes('.click('), false);
  const { replayActions } = await import(`data:text/javascript;base64,${Buffer.from(script).toString('base64')}`);
  const calls = [];
  const page = {
    goto: async (url) => calls.push(['goto', url]),
    getByRole: () => { throw new Error('must not query role for frame element'); },
  };
  await assert.rejects(replayActions(page), /Replay step 0 cannot be located unambiguously \(role: button, name: Pay\)/);
  assert.deepEqual(calls, [['goto', 'https://example.com/orders']]);
});

test('buildReplayScript stops at native password inputs before export and only validates inputs before the stop', async () => {
  const replayPath = await record(true, 'never-store-secret');
  assert.deepEqual(replayScriptStoppedStep(replayPath), { step: 0, role: 'textbox', name: 'Password' });
  const script = buildReplayScript(replayPath);
  assert.ok(script);
  assert.match(script.split('\n')[2], /Replay step 0에서 멈춥니다\(role: textbox, name: Password\)\. 이후 단계는 포함되지 않았습니다\./);
  assert.equal(script.includes('getByRole'), false);
  assert.equal(script.includes('.fill('), false);
  assert.equal(script.includes('input_1'), false);
  assert.equal(script.includes('never-store-secret'), false);
  assert.equal(script.includes('•••'), false);

  const { replayActions } = await import(`data:text/javascript;base64,${Buffer.from(script).toString('base64')}`);
  const calls = [];
  const page = {
    goto: async (url) => calls.push(['goto', url]),
    getByRole: () => { throw new Error('must not query role for password input'); },
  };
  await assert.rejects(replayActions(page), /Replay step 0 cannot be located unambiguously \(role: textbox, name: Password\)/);
  assert.deepEqual(calls, [['goto', 'https://example.com/task']]);

  const mixedPath = {
    version: 2,
    steps: [
      replayStep({ action: 'type', inputSlot: 'input_1', append: false, press_enter: false }, { ...replayTarget('textbox', 'Email', null), type: 'text' }),
      replayStep({ action: 'type', inputSlot: 'input_2', append: false, press_enter: false }, { ...replayTarget('textbox', 'Password', null), type: 'password' }),
      replayStep({ action: 'type', inputSlot: 'input_3', append: false, press_enter: false }, { ...replayTarget('textbox', 'Code', null), type: 'text' }),
    ],
  };
  const mixedScript = buildReplayScript(mixedPath);
  assert.ok(mixedScript);
  assert.equal(mixedScript.includes('input_1'), true);
  assert.equal(mixedScript.includes('input_2'), false);
  assert.equal(mixedScript.includes('input_3'), false);
  const { replayActions: runMixed } = await import(`data:text/javascript;base64,${Buffer.from(mixedScript).toString('base64')}`);
  const mixedCalls = [];
  const mixedPage = {
    goto: async (url) => mixedCalls.push(['goto', url]),
    getByRole: (role, opts) => ({
      fill: async (value) => mixedCalls.push(['fill', role, opts.name, value]),
    }),
  };
  await assert.rejects(runMixed(mixedPage), /input_1.*missing or invalid/);
  assert.deepEqual(mixedCalls, []);
  await assert.rejects(runMixed(mixedPage, { input_1: 'user@example.com' }), /Replay step 1 cannot be located unambiguously \(role: textbox, name: Password\)/);
  assert.deepEqual(mixedCalls, [
    ['goto', 'https://example.com/orders'],
    ['fill', 'textbox', 'Email', 'user@example.com'],
  ]);

  const upperPasswordPath = {
    version: 2,
    steps: [replayStep({ action: 'type', inputSlot: 'input_1', append: false, press_enter: false }, { ...replayTarget('textbox', 'Password', null), type: 'PASSWORD' })],
  };
  assert.deepEqual(replayScriptStoppedStep(upperPasswordPath), { step: 0, role: 'textbox', name: 'Password' });
  assert.equal(buildReplayScript(upperPasswordPath).includes('getByRole'), false);

  const legacyPath = {
    version: 1,
    steps: [replayStep({ action: 'click' }, replayTarget('button', 'Pay', null))],
  };
  assert.equal(normalizeReplayPath(legacyPath), null);
  assert.equal(buildReplayScript(legacyPath), null);
  assert.equal(replayScriptStoppedStep(legacyPath), null);
});

test('unnamed cross-origin frame elements still record a frame stop marker', () => {
  const unnamed = { ref: 12, tag: 'input', role: 'textbox', sessionId: 'oopif-session-2' };
  const captured = captureReplayStep({ url: 'https://example.com/pay', interactiveElements: [unnamed] }, { action: 'type', ref: 12, text: 'hello' }, 0);
  assert.ok(captured);
  assert.equal(captured.target.frame, true);
  assert.equal(captured.target.name, 'frame');
  const framePath = { version: 2, steps: [replayStep(captured.action, captured.target)] };
  assert.equal(normalizeReplayPath(framePath)?.steps[0].target.frame, true);
  assert.deepEqual(replayScriptStoppedStep(framePath), { step: 0, role: 'frame', name: 'frame' });
});
