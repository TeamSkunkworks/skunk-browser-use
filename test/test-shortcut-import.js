import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SchedulerManager } from '../extension/schedule/scheduler.js';
import { markShortcutExecutedForTest } from './test-helpers.js';
import {
  hasStaleImportedScheduleReview, saveSettingsImport, shouldEnableImportedSchedule,
  ScheduleImportReviewStaleError, SettingsImportReviewStaleError,
} from '../extension/settings/settings-transfer.js';
import { parseShortcutTemplate, resolveShortcutPrompt, resolveShortcutReplayPath, shortcutPromptError, shortcutReplayInputs } from '../extension/schedule/shortcut-template.js';

class MemoryLocalStorage {
  constructor() {
    this.store = {};
  }
  async get(keys) {
    const out = {};
    for (const key of [keys].flat()) {
      if (key in this.store) out[key] = structuredClone(this.store[key]);
    }
    return out;
  }
  async set(items) {
    Object.assign(this.store, structuredClone(items));
  }
}

async function withScheduler(run) {
  const previous = globalThis.chrome;
  globalThis.chrome = { storage: { local: new MemoryLocalStorage() } };
  try {
    await run(new SchedulerManager());
  } finally {
    globalThis.chrome = previous;
  }
}

const at = (day, hour = 0, minute = 0) => new Date(2026, 10, day, hour, minute, 0, 0);

const incoming = (command, patch = {}) => ({ command, title: command, prompt: 'run', ...patch });

const dueIds = async (scheduler, when) => (await scheduler.checkDueSchedules(when)).map((item) => item.id);

test('imported shortcut keeps its payload fields and gets a fresh id', () => withScheduler(async (s) => {
  await s.importShortcuts([incoming('/report', { prompt: 'write report', maxTokens: 5000, closeTabsOnSuccess: true })], at(10, 8));
  const [saved] = await s.getShortcuts(at(10, 8));
  assert.equal(saved.command, '/report');
  assert.equal(saved.prompt, 'write report');
  assert.equal(saved.maxTokens, 5000);
  assert.equal(saved.closeTabsOnSuccess, true);
  assert.ok(saved.id);
}));

test('failed backup settings write leaves no imported shortcut or enabled schedule to duplicate on retry', () => withScheduler(async (s) => {
  const storage = chrome.storage.local;
  const settings = {
    sendKey: 'mod-enter',
    siteNotes: [{ host: 'example.com', note: 'new note', updatedAt: 2 }],
  };
  const shortcuts = [incoming('/morning', { schedule: { enabled: true, type: 'daily', time: '09:00' } })];
  await storage.set({ sendKey: 'enter', siteNotes: [{ host: 'example.com', note: 'old note', updatedAt: 1 }] });
  await s.saveShortcut(incoming('/morning', { prompt: 'keep me' }));
  const before = structuredClone(storage.store);
  const set = storage.set.bind(storage);
  storage.set = async (items) => {
    if ('sendKey' in items) throw new Error('storage write rejected');
    await set(items);
  };
  await assert.rejects(saveSettingsImport(s, settings, shortcuts), /storage write rejected/);
  assert.deepEqual(storage.store, before);

  storage.set = set;
  const [added] = await saveSettingsImport(s, settings, shortcuts);
  assert.equal(added.command, '/morning-2');
  assert.deepEqual(storage.store.savedShortcuts, [...before.savedShortcuts, added]);
  assert.equal(added.schedule.enabled, true);
  assert.equal(storage.store.sendKey, settings.sendKey);
  assert.equal(storage.store.siteNotes[0].note, 'new note');
}));

test('importing a command that already exists renames the incoming shortcut without overwriting it', () => withScheduler(async (s) => {
  await s.saveShortcut({ command: '/daily', title: 'original', prompt: 'keep me' }, at(10, 8));
  await s.importShortcuts([incoming('/daily', { prompt: 'incoming' })], at(10, 8));
  await s.importShortcuts([incoming('/daily', { prompt: 'again' })], at(10, 8));
  const list = await s.getShortcuts(at(10, 8));
  assert.deepEqual(list.map((item) => [item.command, item.prompt]), [
    ['/daily', 'keep me'],
    ['/daily-2', 'incoming'],
    ['/daily-3', 'again'],
  ]);
}));

test('two entries with the same command inside one import are both kept under unique commands', () => withScheduler(async (s) => {
  await s.importShortcuts([incoming('/x', { prompt: 'first' }), incoming('/x', { prompt: 'second' })], at(10, 8));
  const list = await s.getShortcuts(at(10, 8));
  assert.deepEqual(list.map((item) => [item.command, item.prompt]), [['/x', 'first'], ['/x-2', 'second']]);
}));

test('import renames case-insensitive collisions, including collisions within the backup', () => withScheduler(async (s) => {
  await s.saveShortcut(incoming('/foo'), at(10, 8));
  await s.saveShortcut(incoming('/FOO-2'), at(10, 8));
  await s.importShortcuts([incoming('/Foo'), incoming('/foo')], at(10, 8));
  assert.deepEqual((await s.getShortcuts(at(10, 8))).map((item) => item.command), ['/foo', '/FOO-2', '/Foo-3', '/foo-4']);
}));

test('suggested task commands skip case-insensitive collisions', () => withScheduler(async (s) => {
  await s.saveShortcut(incoming('/Task-1'), at(10, 8));
  assert.equal(await s.suggestTaskCommand(), '/task-2');
}));

test('imported recurring schedule does not fire for an occurrence that already passed at import time', () => withScheduler(async (s) => {
  await s.importShortcuts([incoming('/morning', { schedule: { enabled: true, type: 'daily', time: '09:00' } })], at(10, 14));
  const [saved] = await s.getShortcuts(at(10, 14));
  assert.deepEqual(await dueIds(s, at(10, 14)), []);
  assert.deepEqual(await dueIds(s, at(10, 23, 59)), []);
  assert.deepEqual(await dueIds(s, at(11, 9, 0)), [saved.id]);
}));

test('enabling an imported schedule preserves both shortcuts and skips old occurrences on every enable', () => withScheduler(async (s) => {
  const [morning, other] = await s.importShortcuts([
    incoming('/morning', { prompt: 'Summarize {{topic|news}}', schedule: { enabled: false, type: 'daily', time: '09:00' } }),
    incoming('/other', { schedule: { enabled: false, type: 'daily', time: '10:00' } }),
  ], at(10, 8));
  await s.setScheduleEnabled(morning.id, true, at(10, 14));
  assert.deepEqual(await dueIds(s, at(10, 14)), []);
  assert.deepEqual(await dueIds(s, at(11, 9)), [morning.id]);
  await markShortcutExecutedForTest(s, morning.id, at(11, 9));
  await s.setScheduleEnabled(morning.id, false, at(11, 10));
  assert.deepEqual(await dueIds(s, at(12, 9)), []);
  await s.setScheduleEnabled(morning.id, true, at(12, 14));
  assert.deepEqual(await dueIds(s, at(12, 14)), []);
  assert.deepEqual(await dueIds(s, at(13, 10)), [morning.id]);
  assert.deepEqual(await s.getShortcuts(at(13, 10)), [{
    ...morning,
    updatedAt: at(12, 14).getTime(),
    schedule: { ...morning.schedule, enabled: true, lastRunTimestamp: at(12, 9).getTime() },
  }, other]);
}));

test('an imported one-time schedule cannot be enabled after its scheduled time', () => withScheduler(async (s) => {
  const [item] = await s.importShortcuts([
    incoming('/once', { schedule: { enabled: false, type: 'once', date: '2026-11-10', time: '09:00' } }),
  ], at(10, 8));
  await assert.rejects(s.setScheduleEnabled(item.id, true, at(10, 9)), RangeError);
  assert.deepEqual(await s.getShortcuts(at(10, 9)), [item]);
  assert.deepEqual(await dueIds(s, at(10, 10)), []);
}));

test('imported schedule discards the exporter run record and recomputes its baseline', () => withScheduler(async (s) => {
  await s.importShortcuts([incoming('/morning', {
    schedule: {
      enabled: true,
      type: 'daily',
      time: '09:00',
      lastRunKey: '2026-11-20',
      lastRunTimestamp: at(20, 9).getTime(),
    },
  })], at(10, 8));
  const [saved] = await s.getShortcuts(at(10, 8));
  assert.equal(saved.schedule.lastRunKey, undefined);
  assert.equal(saved.schedule.lastRunTimestamp, at(9, 9).getTime());
  assert.deepEqual(await dueIds(s, at(10, 9)), [saved.id]);
}));

test('imported one-time schedules in the past are disabled and future ones stay armed', () => withScheduler(async (s) => {
  await s.importShortcuts([
    incoming('/past', { schedule: { enabled: true, type: 'once', date: '2026-11-05', time: '09:00' } }),
    incoming('/future', { schedule: { enabled: true, type: 'once', date: '2026-11-20', time: '09:00' } }),
  ], at(10, 8));
  const list = await s.getShortcuts(at(10, 8));
  const past = list.find((item) => item.command === '/past');
  const future = list.find((item) => item.command === '/future');
  assert.equal(past.schedule.enabled, false);
  assert.equal(future.schedule.enabled, true);
  assert.deepEqual(await dueIds(s, at(20, 9)), [future.id]);
}));

test('an invalid imported schedule rejects the whole import and leaves existing shortcuts unchanged', () => withScheduler(async (s) => {
  await s.saveShortcut({ command: '/existing', title: 'existing', prompt: 'keep' }, at(10, 8));
  await assert.rejects(
    s.importShortcuts([
      incoming('/ok'),
      incoming('/bad', { schedule: { enabled: true, type: 'interval', intervalHours: 0, startTime: '09:00', endTime: '18:00' } }),
    ], at(10, 8)),
    RangeError,
  );
  const list = await s.getShortcuts(at(10, 8));
  assert.deepEqual(list.map((item) => item.command), ['/existing']);
}));

test('imported recurring schedules with a malformed time or day are rejected without saving anything', () => withScheduler(async (s) => {
  await s.saveShortcut({ command: '/existing', title: 'existing', prompt: 'keep' }, at(10, 8));
  const malformed = [
    { enabled: true, type: 'daily', time: 'abc' },
    { enabled: true, type: 'weekly', time: '09:00', dayOfWeek: 42 },
    { enabled: true, type: 'weekly', time: '25:00', dayOfWeek: 1 },
    { enabled: true, type: 'monthly', time: '09:00', dayOfMonth: 0 },
    { enabled: true, type: 'monthly', time: '09:00', dayOfMonth: 1.5 },
  ];
  for (const schedule of malformed) {
    await assert.rejects(s.importShortcuts([incoming('/bad', { schedule })], at(10, 8)), RangeError);
  }
  const list = await s.getShortcuts(at(10, 8));
  assert.deepEqual(list.map((item) => item.command), ['/existing']);
  assert.deepEqual(await dueIds(s, at(11, 9)), []);
}));

test('secret placeholders are not template variables and reach the run unchanged', () => {
  const template = 'login with {{secret:비밀번호}} as {{name|guest}}';
  assert.deepEqual(parseShortcutTemplate(template).slots, [{ name: 'name', defaultValue: 'guest' }]);
  assert.equal(shortcutPromptError(template, { scheduled: true }), null);
  assert.deepEqual(resolveShortcutPrompt(template), { ok: true, text: 'login with {{secret:비밀번호}} as guest' });
  assert.deepEqual(resolveShortcutPrompt('{{secret:pw}}'), { ok: true, text: '{{secret:pw}}' });
});

test('shortcut replay inputs bind only exact non-secret template slots', () => {
  const template = 'run {{input_1|default query}} {{query|latest}} {{secret:pw}}';
  assert.deepEqual(
    shortcutReplayInputs(template, { input_1: '  custom query  ', query: 'unused' }, ['input_1', 'input_2']),
    { input_1: 'custom query' },
  );
  assert.deepEqual(shortcutReplayInputs(template, {}, ['input_1']), { input_1: 'default query' });
});

test('shortcut replay is skipped when template values do not map to replay inputs', () => {
  const replayPath = { steps: [] };
  for (const [template, replaySlots] of [['{{query}}', []], ['{{input_1}}', ['input_2']]]) {
    const replayInputs = shortcutReplayInputs(template, { query: 'new goal', input_1: 'new goal' }, replaySlots);
    assert.deepEqual(replayInputs, {});
    assert.equal(resolveShortcutReplayPath(template, 'new goal', replayPath, replayInputs), null);
  }
  const unchangedTemplate = 'run {{query}}';
  const unchangedReplayInputs = shortcutReplayInputs(unchangedTemplate, { query: '{{query}}' }, []);
  assert.deepEqual(unchangedReplayInputs, {});
  assert.equal(resolveShortcutReplayPath(unchangedTemplate, unchangedTemplate, replayPath, unchangedReplayInputs), null);

  const partialTemplate = 'run {{input_1|mapped}} to {{recipient|unmapped}}';
  const partialInputs = shortcutReplayInputs(
    partialTemplate,
    { input_1: 'new query', recipient: 'Alice' },
    ['input_1'],
  );
  assert.deepEqual(partialInputs, { input_1: 'new query' });
  assert.equal(
    resolveShortcutReplayPath(partialTemplate, 'run new query to Alice', replayPath, partialInputs),
    null,
  );
});

test('shortcut replay remains enabled when the prompt is unchanged or every template value is mapped', () => {
  const replayPath = { steps: [] };
  assert.equal(resolveShortcutReplayPath('static goal', 'static goal', replayPath), replayPath);

  const template = '{{input_1}} {{input_2}}';
  const replayInputs = shortcutReplayInputs(
    template,
    { input_1: 'new goal', input_2: 'today' },
    ['input_1', 'input_2'],
  );
  assert.deepEqual(replayInputs, { input_1: 'new goal', input_2: 'today' });
  assert.equal(resolveShortcutReplayPath(template, 'new goal today', replayPath, replayInputs), replayPath);
});
test('settings import refuses to apply when site notes changed after review', () => withScheduler(async (s) => {
  const storage = chrome.storage.local;
  const reviewed = [{ host: 'shop.example.com', note: 'reviewed note', updatedAt: 1 }];
  await storage.set({ sendKey: 'enter', siteNotes: reviewed });
  await storage.set({ siteNotes: [{ host: 'shop.example.com', note: 'edited elsewhere', updatedAt: 2 }] });
  const before = structuredClone(storage.store);
  await assert.rejects(
    saveSettingsImport(
      s,
      { sendKey: 'mod-enter', siteNotes: [{ host: 'shop.example.com', note: 'imported note', updatedAt: 3 }] },
      [incoming('/daily')],
      { expectedSiteNotes: reviewed },
    ),
    (error) => {
      assert.ok(error instanceof SettingsImportReviewStaleError);
      assert.deepEqual(error.siteNotes, storage.store.siteNotes);
      return true;
    },
  );
  assert.deepEqual(storage.store, before);
}));

test('schedule import review becomes stale when a selected one-time schedule expires', () => {
  const schedule = { enabled: true, type: 'once', date: '2026-11-10', time: '09:30' };
  const shortcuts = [incoming('/once', { schedule })];
  const reviewed = [incoming('/once', { schedule: { ...schedule } })];

  assert.equal(shouldEnableImportedSchedule(schedule, true, at(10, 9, 29)), true);
  assert.equal(hasStaleImportedScheduleReview(shortcuts, [0], reviewed, true, at(10, 9, 29)), false);
  assert.equal(shouldEnableImportedSchedule(schedule, true, at(10, 9, 31)), false);
  assert.equal(hasStaleImportedScheduleReview(shortcuts, [0], reviewed, true, at(10, 9, 31)), true);
});

test('settings import refuses an expired one-time schedule after review', () => withScheduler(async (s) => {
  const schedule = { enabled: true, type: 'once', date: '2026-11-10', time: '09:30' };
  const shortcuts = [incoming('/once', { schedule })];

  await assert.rejects(
    saveSettingsImport(s, {}, shortcuts, {
      scheduleReview: {
        sourceShortcuts: shortcuts,
        selectedIndexes: [0],
        enableSchedules: true,
      },
      now: at(10, 9, 31),
    }),
    (error) => error instanceof ScheduleImportReviewStaleError,
  );

  assert.deepEqual(await s.getShortcuts(), []);
}));


test('settings import uses the schedule review timestamp when importing one-time schedules', () => withScheduler(async (s) => {
  const occurrence = new Date(Math.floor(Date.now() / 60000) * 60000 - 60000);
  const reviewTime = new Date(occurrence.getTime() - 1);
  const date = `${occurrence.getFullYear()}-${String(occurrence.getMonth() + 1).padStart(2, '0')}-${String(occurrence.getDate()).padStart(2, '0')}`;
  const time = `${String(occurrence.getHours()).padStart(2, '0')}:${String(occurrence.getMinutes()).padStart(2, '0')}`;

  const [imported] = await saveSettingsImport(
    s,
    {},
    [incoming('/once', { schedule: { enabled: true, type: 'once', date, time } })],
    { now: reviewTime },
  );

  assert.equal(imported.schedule.enabled, true);
}));
