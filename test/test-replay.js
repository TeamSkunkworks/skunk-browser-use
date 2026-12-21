import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentLoop } from '../extension/agent/loop/agent-loop.js';
import { buildReplayScript, captureReplayStep, normalizeReplayPath, replayIdentity, replayInputSlots, replayScriptStoppedStep, resolveReplayAction } from '../extension/agent/replay.js';
import { MODEL_SCREEN_MAX_FRAMES_PER_RUN } from '../extension/agent/media/screen-capture.js';
import { SchedulerManager } from '../extension/schedule/scheduler.js';
import { createScheduledRunner } from '../extension/schedule/scheduled-runner.js';
import { supportActionExecution } from '../extension/shared/action-execution.js';
import { replayStep, replayTarget } from './replay-fixtures.js';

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
