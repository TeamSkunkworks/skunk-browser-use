import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { DuplicateShortcutError, isExpiredOnceSchedule, SchedulerManager, watchStateChanged } from '../extension/schedule/scheduler.js';
import { evaluateWatchCondition, readWatchedSnapshot, watchTextExpression } from '../extension/schedule/scheduled-watch.js';
import { markShortcutExecutedForTest } from './test-helpers.js';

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

const shortcutFor = (id, schedule, patch = {}) => ({
  id,
  command: `/${id}`,
  title: id,
  prompt: 'run',
  schedule,
  ...patch,
});

const interval = (patch = {}) => ({
  enabled: true,
  type: 'interval',
  intervalHours: 3,
  startTime: '09:00',
  endTime: '18:00',
  ...patch,
});

const once = (date, time) => ({ enabled: true, type: 'once', date, time });

const dueIds = async (scheduler, when) => (await scheduler.checkDueSchedules(when)).map((item) => item.id);

for (const [scenario, change] of [
  ['the user disables the schedule', (s, item) => s.saveShortcut(
    shortcutFor(item.id, { ...item.schedule, enabled: false }), at(10, 9, 1),
  )],
  ['the user edits the schedule time', (s, item) => s.saveShortcut(
    shortcutFor(item.id, { ...item.schedule, time: '10:00' }), at(10, 9, 1),
  )],
  ['a later run advances the cursor', (s, item) => markShortcutExecutedForTest(s, item.id, at(10, 9, 1))],
]) {
  test(`a late refusal preserves the recurring schedule when ${scenario}`, () => withScheduler(async (s) => {
    await s.saveShortcut(shortcutFor('daily', { enabled: true, type: 'daily', time: '09:00' }), at(10, 8));
    const [due] = await s.checkDueSchedules(at(10, 9));
    await s.beginScheduledOccurrence(due);
    await s.interruptScheduledOccurrence(due);

    const [interrupted] = await s.getShortcuts(at(10, 9));
    await change(s, interrupted);
    const [changed] = await s.getShortcuts(at(10, 9, 1));

    await s.markScheduledOccurrenceRefused(due);

    const [saved] = await s.getShortcuts(at(10, 9, 1));
    assert.deepEqual(saved.schedule, changed.schedule);
    assert.deepEqual(await dueIds(s, at(10, 9, 1)), []);
  }));
}

test('change-only preference persists across create, partial update and import round trip', () => withScheduler(async (s) => {
  await s.saveShortcut(shortcutFor('change-only', { enabled: false }, { notifyOnChangeOnly: true }), at(10));
  let [saved] = await s.getShortcuts(at(10));
  assert.equal(saved.notifyOnChangeOnly, true);
  await s.saveShortcut({ id: saved.id, command: saved.command, title: '수정' }, at(10));
  [saved] = await s.getShortcuts(at(10));
  assert.equal(saved.notifyOnChangeOnly, true);
  const exported = JSON.parse(JSON.stringify([saved]));
  const imported = await s.importShortcuts(exported, at(10));
  assert.equal(imported[1].notifyOnChangeOnly, true);
  await s.saveShortcut({ id: saved.id, command: saved.command, notifyOnChangeOnly: false }, at(10));
  [saved] = await s.getShortcuts(at(10));
  assert.equal(Object.hasOwn(saved, 'notifyOnChangeOnly'), false);
  await s.saveShortcut(shortcutFor('invalid-flag', { enabled: false }, { notifyOnChangeOnly: 'true' }), at(10));
  const invalid = (await s.getShortcuts(at(10))).find((item) => item.id === 'invalid-flag');
  assert.equal(Object.hasOwn(invalid, 'notifyOnChangeOnly'), false);
}));

test('save-on-complete preference persists across create, partial update and import round trip', () => withScheduler(async (s) => {
  await s.saveShortcut(shortcutFor('save-file', { enabled: false }, { saveOnComplete: true }), at(10));
  let [saved] = await s.getShortcuts(at(10));
  assert.equal(saved.saveOnComplete, true);
  await s.saveShortcut({ id: saved.id, command: saved.command, title: '수정' }, at(10));
  [saved] = await s.getShortcuts(at(10));
  assert.equal(saved.saveOnComplete, true);
  const exported = JSON.parse(JSON.stringify([saved]));
  const imported = await s.importShortcuts(exported, at(10));
  assert.equal(imported[1].saveOnComplete, true);
  await s.saveShortcut({ id: saved.id, command: saved.command, saveOnComplete: false }, at(10));
  [saved] = await s.getShortcuts(at(10));
  assert.equal(Object.hasOwn(saved, 'saveOnComplete'), false);
  await s.saveShortcut(shortcutFor('invalid-save-flag', { enabled: false }, { saveOnComplete: 'true' }), at(10));
  const invalid = (await s.getShortcuts(at(10))).find((item) => item.id === 'invalid-save-flag');
  assert.equal(Object.hasOwn(invalid, 'saveOnComplete'), false);
}));

test('daily, weekly and monthly schedules fire once per occurrence and catch up after a miss', () => withScheduler(async (s) => {
  const weekday = at(10).getDay();
  await s.saveShortcut(shortcutFor('sc_daily', { enabled: true, type: 'daily', time: '09:00' }), at(10, 8));
  await s.saveShortcut(shortcutFor('sc_weekly', { enabled: true, type: 'weekly', dayOfWeek: weekday, time: '09:00' }), at(10, 8));
  await s.saveShortcut(shortcutFor('sc_monthly', { enabled: true, type: 'monthly', dayOfMonth: 15, time: '14:30' }), at(10, 8));

  assert.deepEqual(await dueIds(s, at(10, 8, 30)), []);
  assert.deepEqual(await dueIds(s, at(10, 9, 0)), ['sc_daily', 'sc_weekly']);
  await markShortcutExecutedForTest(s, 'sc_daily', at(10, 9, 0));
  await markShortcutExecutedForTest(s, 'sc_weekly', at(10, 9, 0));
  assert.deepEqual(await dueIds(s, at(10, 10, 0)), []);
  assert.ok((await dueIds(s, at(15, 14, 30))).includes('sc_monthly'));
  assert.ok((await dueIds(s, at(11, 9, 15))).includes('sc_daily'));
}));

test('recurring schedule saved after its time does not fire until the next occurrence', () => withScheduler(async (s) => {
  await s.saveShortcut(shortcutFor('sc_late', { enabled: true, type: 'daily', time: '09:00' }), at(10, 14, 0));
  assert.deepEqual(await dueIds(s, at(10, 14, 0)), []);
  assert.deepEqual(await dueIds(s, at(10, 23, 59)), []);
  assert.deepEqual(await dueIds(s, at(11, 9, 0)), ['sc_late']);
}));

test('once schedule fires at its exact local time and stays due when missed', () => withScheduler(async (s) => {
  await s.saveShortcut(shortcutFor('sc_once', once('2026-11-12', '09:30')), at(10, 8));
  assert.deepEqual(await dueIds(s, at(12, 9, 29)), []);
  assert.deepEqual(await dueIds(s, at(12, 9, 30)), ['sc_once']);
  assert.deepEqual(await dueIds(s, at(12, 15, 0)), ['sc_once']);
  assert.deepEqual(await dueIds(s, at(13, 10, 0)), ['sc_once']);
}));

test('once schedule saved with a past local date and time is rejected', () => withScheduler(async (s) => {
  await assert.rejects(
    s.saveShortcut(shortcutFor('sc_past', once('2026-11-10', '07:00')), at(10, 8)),
    RangeError,
  );
  assert.deepEqual(await s.getShortcuts(), []);
}));

test('markScheduledOccurrenceAccepted disables a once schedule while keeping the shortcut and its command usable', () => withScheduler(async (s) => {
  await s.saveShortcut(shortcutFor('sc_once', once('2026-11-12', '09:30')), at(10, 8));
  const [due] = await s.checkDueSchedules(at(12, 15, 0));
  assert.equal(due?.id, 'sc_once');
  assert.equal(await s.beginScheduledOccurrence(due), true);
  assert.equal((await s.markScheduledOccurrenceAccepted(due, at(12, 15, 0)))?.status, 'accepted');
  assert.deepEqual(await dueIds(s, at(12, 15, 30)), []);
  assert.deepEqual(await dueIds(s, at(13, 10, 0)), []);

  const [saved] = await s.getShortcuts(at(13, 10));
  assert.equal(saved.id, 'sc_once');
  assert.equal(saved.command, '/sc_once');
  assert.equal(saved.schedule.enabled, false);
  assert.deepEqual((await s.searchShortcuts('/sc_once')).map((item) => item.id), ['sc_once']);

  await s.saveShortcut(shortcutFor('sc_once', saved.schedule, { prompt: 'updated' }), at(13, 10));
  const [edited] = await s.getShortcuts(at(13, 10));
  assert.equal(edited.prompt, 'updated');
  assert.deepEqual(await dueIds(s, at(14, 9, 0)), []);
}));

test('editing a completed once schedule to a future date executes it again', () => withScheduler(async (s) => {
  await s.saveShortcut(shortcutFor('sc_once', once('2026-11-12', '09:30')), at(10, 8));
  await markShortcutExecutedForTest(s, 'sc_once', at(12, 9, 30));

  await s.saveShortcut(shortcutFor('sc_once', once('2026-11-12', '09:30'), { prompt: 'same date' }), at(13, 10));
  assert.deepEqual(await dueIds(s, at(13, 10, 0)), []);
  assert.deepEqual(await dueIds(s, at(14, 9, 30)), []);

  await s.saveShortcut(shortcutFor('sc_once', once('2026-11-15', '09:30')), at(13, 10));
  assert.deepEqual(await dueIds(s, at(13, 10, 0)), []);
  assert.deepEqual(await dueIds(s, at(15, 9, 29)), []);
  assert.deepEqual(await dueIds(s, at(15, 9, 30)), ['sc_once']);
}));

test('interval schedule fires on anchored occurrences and includes the window end', () => withScheduler(async (s) => {
  await s.saveShortcut(shortcutFor('sc_every', interval()), at(10, 13, 30));
  assert.deepEqual(await dueIds(s, at(10, 13, 30)), []);
  assert.deepEqual(await dueIds(s, at(10, 14, 59)), []);
  assert.deepEqual(await dueIds(s, at(10, 15, 0)), ['sc_every']);

  await markShortcutExecutedForTest(s, 'sc_every', at(10, 15, 0));
  assert.deepEqual(await dueIds(s, at(10, 17, 59)), []);
  assert.deepEqual(await dueIds(s, at(10, 18, 0)), ['sc_every']);
  assert.deepEqual(await dueIds(s, new Date(2026, 10, 10, 18, 0, 59, 0)), ['sc_every']);

  await markShortcutExecutedForTest(s, 'sc_every', at(10, 18, 0));
  assert.deepEqual(await dueIds(s, at(10, 18, 30)), []);
  assert.deepEqual(await dueIds(s, at(11, 8, 59)), []);
  assert.deepEqual(await dueIds(s, at(11, 9, 0)), ['sc_every']);
}));

test('interval schedule catches up only the latest missed occurrence once', () => withScheduler(async (s) => {
  await s.saveShortcut(shortcutFor('sc_every', interval()), at(10, 8, 0));
  await markShortcutExecutedForTest(s, 'sc_every', at(11, 9, 0));

  assert.deepEqual(await dueIds(s, at(11, 13, 30)), ['sc_every']);
  await markShortcutExecutedForTest(s, 'sc_every', at(11, 13, 30));
  assert.deepEqual(await dueIds(s, at(11, 14, 0)), []);
  assert.deepEqual(await dueIds(s, at(11, 14, 59)), []);
  assert.deepEqual(await dueIds(s, at(11, 15, 0)), ['sc_every']);
}));

test('interval schedules handle DST gaps, saves during gaps and repeated local times', async () => {
  const previousTZ = process.env.TZ;
  process.env.TZ = 'America/New_York';
  try {
    for (const [day, expected] of [[8, ['03:30']], [9, ['02:30', '03:30']]]) {
      await withScheduler(async (s) => {
        const local = (hour, minute) => new Date(2026, 2, day, hour, minute);
        await s.saveShortcut(shortcutFor('sc_dst', interval({
          intervalHours: 1, startTime: '00:30', endTime: '06:00',
        })), new Date(2026, 2, day - 1, 12));
        await markShortcutExecutedForTest(s, 'sc_dst', local(1, 30));
        const fires = [];
        for (let tick = local(1, 30).getTime() + 60000; tick < local(4, 0).getTime(); tick += 60000) {
          const now = new Date(tick);
          const due = await s.checkDueSchedules(now);
          if (now.getHours() === 3 && now.getMinutes() === 0) assert.deepEqual(due, []);
          for (const item of due) {
            assert.ok(item.occurrenceTimestamp <= tick);
            fires.push(`${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`);
            await markShortcutExecutedForTest(s, item.id, now);
            assert.deepEqual(await dueIds(s, now), []);
          }
        }
        assert.deepEqual(fires, expected);
      });
    }
    await withScheduler(async (s) => {
      const local = (hour, minute) => new Date(2026, 2, 8, hour, minute);
      await s.saveShortcut(shortcutFor('sc_gap_save', interval({
        intervalHours: 1, startTime: '00:30', endTime: '06:00',
      })), local(3, 10));
      assert.deepEqual(await dueIds(s, local(3, 10)), []);
      assert.deepEqual(await dueIds(s, local(3, 29)), []);
      assert.deepEqual(await dueIds(s, local(3, 30)), ['sc_gap_save']);
      await markShortcutExecutedForTest(s, 'sc_gap_save', local(3, 30));
      assert.deepEqual(await dueIds(s, local(3, 31)), []);
    });
    await withScheduler(async (s) => {
      await s.saveShortcut(shortcutFor('sc_fall', interval({
        intervalHours: 1, startTime: '00:30', endTime: '06:00',
      })), new Date('2026-10-31T12:00:00-04:00'));
      await markShortcutExecutedForTest(s, 'sc_fall', new Date('2026-11-01T00:30:00-04:00'));
      const fires = [];
      const stop = new Date('2026-11-01T03:00:00-05:00').getTime();
      for (let tick = new Date('2026-11-01T01:00:00-04:00').getTime(); tick <= stop; tick += 60000) {
        const now = new Date(tick);
        const due = await s.checkDueSchedules(now);
        for (const item of due) {
          assert.ok(item.occurrenceTimestamp <= tick);
          fires.push(now.toISOString());
          await markShortcutExecutedForTest(s, item.id, now);
        }
      }
      assert.deepEqual(fires, ['2026-11-01T05:30:00.000Z', '2026-11-01T07:30:00.000Z']);
    });
    await withScheduler(async (s) => {
      const local = (hour, minute) => new Date(2026, 2, 8, hour, minute);
      await s.saveShortcut(shortcutFor('sc_gap_catchup', interval({
        intervalHours: 1, startTime: '00:30', endTime: '06:00',
      })), local(0, 40));
      const dueAt310 = await s.checkDueSchedules(local(3, 10));
      assert.equal(dueAt310.length, 1);
      assert.equal(dueAt310[0].occurrenceTimestamp, local(1, 30).getTime());
      await markShortcutExecutedForTest(s, 'sc_gap_catchup', local(3, 10));
      assert.deepEqual(await dueIds(s, local(3, 15)), []);
      const dueAt330 = await s.checkDueSchedules(local(3, 30));
      assert.equal(dueAt330.length, 1);
      assert.equal(dueAt330[0].occurrenceTimestamp, local(3, 30).getTime());
      await markShortcutExecutedForTest(s, 'sc_gap_catchup', local(3, 30));
      assert.deepEqual(await dueIds(s, local(3, 35)), []);
    });
    await withScheduler(async (s) => {
      await s.saveShortcut(shortcutFor('sc_fall_catchup', interval({
        intervalHours: 1, startTime: '00:30', endTime: '06:00',
      })), new Date('2026-10-31T12:00:00-04:00'));
      const due = await s.checkDueSchedules(new Date('2026-11-01T06:15:00.000Z'));
      assert.equal(due.length, 1);
      assert.equal(due[0].occurrenceTimestamp, new Date('2026-11-01T05:30:00.000Z').getTime());
    });
  } finally {
    if (previousTZ === undefined) delete process.env.TZ;
    else process.env.TZ = previousTZ;
  }
});

test('interval schedule runs a DST-shifted last occurrence once inside the shifted window and keeps normal endTime suppression', async () => {
  const previousTZ = process.env.TZ;
  process.env.TZ = 'America/New_York';
  try {
    await withScheduler(async (s) => {
      const local = (day, hour, minute, second = 0) => new Date(2026, 2, day, hour, minute, second, 0);
      await s.saveShortcut(shortcutFor('sc_dst_end', interval({
        intervalHours: 1, startTime: '01:30', endTime: '02:30',
      })), local(7, 12, 0));
      await markShortcutExecutedForTest(s, 'sc_dst_end', local(8, 1, 30));
      const fires = [];
      for (let tick = local(8, 1, 30).getTime() + 60000; tick <= local(8, 4, 0).getTime(); tick += 60000) {
        const now = new Date(tick);
        const due = await s.checkDueSchedules(now);
        for (const item of due) {
          assert.equal(item.occurrenceTimestamp, local(8, 3, 30).getTime());
          const validated = await s.validateScheduledOccurrence(item, now);
          assert.equal(validated?.occurrenceTimestamp, item.occurrenceTimestamp);
          const validatedEndOfMinute = await s.validateScheduledOccurrence(item, local(8, 3, 30, 59));
          assert.equal(validatedEndOfMinute?.occurrenceTimestamp, item.occurrenceTimestamp);
          fires.push(`${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`);
          await markShortcutExecutedForTest(s, item.id, now);
        }
      }
      assert.deepEqual(fires, ['03:30']);

      await markShortcutExecutedForTest(s, 'sc_dst_end', local(9, 1, 30));
      assert.deepEqual(await dueIds(s, local(9, 2, 30)), ['sc_dst_end']);
      assert.deepEqual(await dueIds(s, local(9, 2, 31)), []);
      assert.deepEqual(await dueIds(s, local(9, 3, 30)), []);
    });

    await withScheduler(async (s) => {
      const local = (hour, minute) => new Date(2026, 2, 8, hour, minute);
      await s.saveShortcut(shortcutFor('sc_dst_end_miss', interval({
        intervalHours: 1, startTime: '01:30', endTime: '02:30',
      })), new Date(2026, 2, 7, 12, 0));
      await markShortcutExecutedForTest(s, 'sc_dst_end_miss', local(1, 30));
      const [due] = await s.checkDueSchedules(local(3, 30));
      assert.equal(due.occurrenceTimestamp, local(3, 30).getTime());
      assert.deepEqual(await dueIds(s, local(3, 31)), []);
      assert.equal(await s.validateScheduledOccurrence(due, local(3, 31)), null);
    });

    await withScheduler(async (s) => {
      const local = (hour, minute) => new Date(2026, 2, 8, hour, minute);
      await s.saveShortcut(shortcutFor('sc_dst_last_after_end', interval({
        intervalHours: 1, startTime: '01:30', endTime: '03:00',
      })), new Date(2026, 2, 7, 12, 0));
      await markShortcutExecutedForTest(s, 'sc_dst_last_after_end', local(1, 30));
      const [due] = await s.checkDueSchedules(local(3, 30));
      assert.equal(due.occurrenceTimestamp, local(3, 30).getTime());
      assert.equal((await s.validateScheduledOccurrence(due, local(3, 30)))?.occurrenceTimestamp, local(3, 30).getTime());
      assert.deepEqual(await dueIds(s, local(3, 31)), []);
    });
  } finally {
    if (previousTZ === undefined) delete process.env.TZ;
    else process.env.TZ = previousTZ;
  }
});

test('interval schedule is suppressed outside the window and resumes at the next window start', () => withScheduler(async (s) => {
  await s.saveShortcut(shortcutFor('sc_every', interval()), at(10, 8, 0));
  await markShortcutExecutedForTest(s, 'sc_every', at(11, 15, 0));

  assert.deepEqual(await dueIds(s, at(11, 18, 1)), []);
  assert.deepEqual(await dueIds(s, at(11, 20, 0)), []);
  assert.deepEqual(await dueIds(s, at(12, 8, 0)), []);
  assert.deepEqual(await dueIds(s, at(12, 9, 0)), ['sc_every']);
}));

test('an interval occurrence still awaiting dispatch stays pending outside its window', () => withScheduler(async (s) => {
  await s.saveShortcut(shortcutFor('sc_every', interval()), at(10, 8, 0));
  const [item] = await s.checkDueSchedules(at(11, 18, 0));
  const pending = new Map();

  assert.deepEqual(await s.checkDueSchedules(at(11, 18, 1), pending), []);
  assert.equal(pending.get(item.id), item.occurrenceTimestamp);
}));

test('interval settings edit keeps the already-passed occurrence from firing retroactively', () => withScheduler(async (s) => {
  await s.saveShortcut(shortcutFor('sc_every', interval()), at(10, 13, 30));
  await s.saveShortcut(shortcutFor('sc_every', interval({ intervalHours: 2 }), { prompt: 'edited' }), at(10, 13, 45));
  assert.deepEqual(await dueIds(s, at(10, 13, 45)), []);
  assert.deepEqual(await dueIds(s, at(10, 14, 59)), []);
  assert.deepEqual(await dueIds(s, at(10, 15, 0)), ['sc_every']);
}));

test('invalid interval settings are rejected on save', () => withScheduler(async (s) => {
  for (const intervalHours of [0, -1, 1.5, Number.NaN]) {
    await assert.rejects(
      s.saveShortcut(shortcutFor('sc_bad', interval({ intervalHours })), at(10, 8)),
      RangeError,
    );
  }
  for (const window of [{ startTime: '18:00', endTime: '09:00' }, { startTime: '09:00', endTime: '09:00' }]) {
    await assert.rejects(
      s.saveShortcut(shortcutFor('sc_bad', interval(window)), at(10, 8)),
      RangeError,
    );
  }
  assert.deepEqual(await s.getShortcuts(), []);
}));

test('invalid once dates are rejected on save', () => withScheduler(async (s) => {
  for (const date of ['2027-02-30', '2027-13-01']) {
    await assert.rejects(
      s.saveShortcut(shortcutFor('sc_bad', once(date, '09:30')), at(10, 8)),
      RangeError,
    );
  }
  assert.deepEqual(await s.getShortcuts(), []);
}));

test('duplicate command still rejects while a completed once shortcut holds it', () => withScheduler(async (s) => {
  await s.saveShortcut(shortcutFor('sc_once', once('2026-11-12', '09:30')), at(10, 8));
  await markShortcutExecutedForTest(s, 'sc_once', at(12, 9, 30));
  await assert.rejects(
    s.saveShortcut({ id: 'sc_other', command: '/sc_once', prompt: 'x', schedule: { enabled: false, type: 'daily', time: '09:00' } }, at(13, 10)),
    DuplicateShortcutError,
  );
}));

test('unchanged past once schedule resaved while enabled keeps its missed catch-up', () => withScheduler(async (s) => {
  await s.saveShortcut(shortcutFor('sc_once', once('2026-11-12', '09:30')), at(10, 8));
  await s.saveShortcut(shortcutFor('sc_once', once('2026-11-12', '09:30'), { prompt: 'resaved' }), at(13, 10));
  assert.deepEqual(await dueIds(s, at(13, 10, 0)), ['sc_once']);
  await markShortcutExecutedForTest(s, 'sc_once', at(13, 10, 0));
  assert.deepEqual(await dueIds(s, at(13, 11, 0)), []);
}));

const watchSchedule = (patch = {}) => ({
  enabled: true,
  type: 'watch',
  url: 'https://example.com/news',
  intervalMinutes: 30,
  mode: 'notify',
  ...patch,
});

test('watch schedules reject non-https urls and intervals under 15 minutes', () => withScheduler(async (s) => {
  await assert.rejects(s.saveShortcut(shortcutFor('w', watchSchedule({ url: 'http://example.com/news' })), at(10, 9)), RangeError);
  await assert.rejects(s.saveShortcut(shortcutFor('w', watchSchedule({ intervalMinutes: 10 })), at(10, 9)), RangeError);
  assert.deepEqual(await s.getShortcuts(at(10, 9)), []);
}));

test('watch checks are due at creation, then once per interval after the last check', () => withScheduler(async (s) => {
  await s.saveShortcut(shortcutFor('w', watchSchedule()), at(10, 9, 0));
  assert.deepEqual(await dueIds(s, at(10, 9, 0)), ['w']);
  await markShortcutExecutedForTest(s, 'w', at(10, 9, 0));
  assert.deepEqual(await dueIds(s, at(10, 9, 29)), []);
  assert.deepEqual(await dueIds(s, at(10, 9, 30)), ['w']);
}));

test('a watch resumes on its normal interval after the clock moves back', () => withScheduler(async (s) => {
  await s.saveShortcut(shortcutFor('w', watchSchedule()), at(10, 9));
  const jumped = at(12, 9);
  assert.deepEqual(await dueIds(s, jumped), ['w']);
  await markShortcutExecutedForTest(s, 'w', jumped);

  assert.deepEqual(await dueIds(s, at(10, 10)), []);
  const restarted = new SchedulerManager();
  assert.deepEqual(await dueIds(restarted, at(10, 10, 15)), []);
  assert.deepEqual(await dueIds(restarted, at(10, 10, 29)), []);
  assert.deepEqual(await dueIds(restarted, at(10, 10, 30)), ['w']);
  await markShortcutExecutedForTest(restarted, 'w', at(10, 10, 30));
  assert.deepEqual(await dueIds(restarted, at(10, 10, 31)), []);
  assert.deepEqual(await dueIds(restarted, at(10, 11)), ['w']);
}));

test('a watch check missed for hours runs once and does not queue the missed slots', () => withScheduler(async (s) => {
  await s.saveShortcut(shortcutFor('w', watchSchedule()), at(10, 9, 0));
  await markShortcutExecutedForTest(s, 'w', at(10, 9, 0));
  assert.deepEqual(await dueIds(s, at(10, 15, 0)), ['w']);
  await markShortcutExecutedForTest(s, 'w', at(10, 15, 0));
  assert.deepEqual(await dueIds(s, at(10, 15, 29)), []);
}));

test('the watch digest survives title edits and is dropped when the watch settings change', () => withScheduler(async (s) => {
  await s.saveShortcut(shortcutFor('w', watchSchedule()), at(10, 9, 0));
  const [due] = await s.checkDueSchedules(at(10, 9, 0));
  await s.saveWatchDigest('w', 'digest-1', due.schedule);
  await s.saveShortcut({ id: 'w', command: '/w', title: '새 제목' }, at(10, 9, 5));
  let [saved] = await s.getShortcuts(at(10, 9, 5));
  assert.equal(saved.lastDigest, 'digest-1');
  await s.saveShortcut({ id: 'w', command: '/w', title: '새 제목', schedule: watchSchedule({ intervalMinutes: 60 }) }, at(10, 9, 6));
  [saved] = await s.getShortcuts(at(10, 9, 6));
  assert.equal(saved.lastDigest, undefined);
}));

test('a watch digest read before settings change is not saved', async () => {
  for (const patch of [{ url: 'https://example.com/other' }, { phrase: 'new' }, { mode: 'run' }, { intervalMinutes: 60 }, { enabled: false }]) {
    await withScheduler(async (s) => {
      const original = watchSchedule();
      await s.saveShortcut(shortcutFor('w', original), at(10, 9, 0));
      await s.saveShortcut(shortcutFor('w', watchSchedule(patch)), at(10, 9, 5));
      assert.equal(await s.saveWatchDigest('w', 'digest-old', original), false);
      const [saved] = await s.getShortcuts(at(10, 9, 5));
      assert.equal(saved.lastDigest, undefined);
    });
  }
});
test('a legacy started marker without execution confirmation restores its digest after restart', () => withScheduler(async (s) => {
  const schedule = watchSchedule({ mode: 'run' });
  await s.saveShortcut(shortcutFor('w', schedule), at(10, 8, 30));
  await s.saveWatchDigest('w', 'before', schedule);
  const [due] = await s.checkDueSchedules(at(10, 8, 30));
  await markShortcutExecutedForTest(s, 'w', at(10, 8, 30));
  assert.equal(await s.beginWatchRun('w', 'after', schedule, due.occurrenceTimestamp, 'before'), true);

  const { savedShortcuts } = await chrome.storage.local.get('savedShortcuts');
  savedShortcuts[0].watchRun.started = true;
  await chrome.storage.local.set({ savedShortcuts });

  const restarted = new SchedulerManager();
  const [retry] = await restarted.checkDueSchedules(at(10, 9));
  assert.equal(retry.occurrenceTimestamp, at(10, 9).getTime());
  assert.equal(retry.lastDigest, 'before');
  assert.equal(retry.watchRun, undefined);
}));

test('an unstarted watch run restores its digest after the scheduler restarts', () => withScheduler(async (s) => {
  const schedule = watchSchedule({ mode: 'run' });
  await s.saveShortcut(shortcutFor('w', schedule), at(10, 8, 30));
  await s.saveWatchDigest('w', 'before', schedule);
  const [due] = await s.checkDueSchedules(at(10, 8, 30));
  await markShortcutExecutedForTest(s, 'w', at(10, 8, 30));
  assert.equal(await s.beginWatchRun('w', 'after', schedule, due.occurrenceTimestamp, 'before'), true);

  const restarted = new SchedulerManager();
  const [retry] = await restarted.checkDueSchedules(at(10, 9));
  assert.equal(retry.occurrenceTimestamp, at(10, 9).getTime());
  assert.equal(retry.lastDigest, 'before');
  assert.equal(retry.watchRun, undefined);
}));

test('an execution-started watch run keeps its consumed digest after the scheduler restarts', () => withScheduler(async (s) => {
  const schedule = watchSchedule({ mode: 'run' });
  await s.saveShortcut(shortcutFor('w', schedule), at(10, 8, 30));
  await s.saveWatchDigest('w', 'before', schedule);
  const [due] = await s.checkDueSchedules(at(10, 8, 30));
  await markShortcutExecutedForTest(s, 'w', at(10, 8, 30));
  assert.equal(await s.beginWatchRun('w', 'after', schedule, due.occurrenceTimestamp, 'before'), true);
  assert.equal(await s.markWatchRunExecutionStarted('w', schedule, due.occurrenceTimestamp), true);
  assert.equal(await s.finishWatchRun('w', schedule, due.occurrenceTimestamp), true);

  const restarted = new SchedulerManager();
  const [next] = await restarted.checkDueSchedules(at(10, 9));
  assert.equal(next.lastDigest, 'after');
  assert.equal(next.watchRun, undefined);
}));

test('a watch run cancelled after its start marker restores its digest', () => withScheduler(async (s) => {
  const schedule = watchSchedule({ mode: 'run' });
  await s.saveShortcut(shortcutFor('w', schedule), at(10, 8, 30));
  await s.saveWatchDigest('w', 'before', schedule);
  const [due] = await s.checkDueSchedules(at(10, 8, 30));
  await markShortcutExecutedForTest(s, 'w', at(10, 8, 30));
  assert.equal(await s.beginWatchRun('w', 'after', schedule, due.occurrenceTimestamp, 'before'), true);
  assert.equal(await s.markWatchRunExecutionStarted('w', schedule, due.occurrenceTimestamp), true);
  assert.equal(await s.finishWatchRun('w', schedule, due.occurrenceTimestamp, false), true);

  const restarted = new SchedulerManager();
  const [retry] = await restarted.checkDueSchedules(at(10, 9));
  assert.equal(retry.lastDigest, 'before');
  assert.equal(retry.watchRun, undefined);
}));

test('watch settings changes discard an unfinished run record', () => withScheduler(async (s) => {
  const schedule = watchSchedule({ mode: 'run' });
  await s.saveShortcut(shortcutFor('w', schedule), at(10, 8, 30));
  await s.saveWatchDigest('w', 'before', schedule);
  const [due] = await s.checkDueSchedules(at(10, 8, 30));
  await markShortcutExecutedForTest(s, 'w', at(10, 8, 30));
  assert.equal(await s.beginWatchRun('w', 'after', schedule, due.occurrenceTimestamp, 'before'), true);

  await s.saveShortcut(shortcutFor('w', watchSchedule({ mode: 'notify' })), at(10, 8, 35));
  const [saved] = await s.getShortcuts(at(10, 8, 35));
  assert.equal(saved.watchRun, undefined);
  assert.equal(saved.lastDigest, undefined);
}));

test('a duplicate check ignores letter case, matching how MCP resolves shortcut commands', () => withScheduler(async (s) => {
  await s.saveShortcut(shortcutFor('sc_upper', { ...once('2026-11-12', '09:30'), enabled: false }), at(10, 8));
  await assert.rejects(
    s.saveShortcut({ id: 'sc_lower', command: '/SC_UPPER', prompt: 'x', schedule: { enabled: false, type: 'daily', time: '09:00' } }, at(13, 10)),
    DuplicateShortcutError,
  );
}));

test('설정 가져오기 미리보기에서 지난 한 번 예약은 자동 실행 대상으로 세지 않는다', () => withScheduler(async (s) => {
  const now = at(10, 9, 30);
  const expired = once('2026-11-10', '09:30');
  const future = once('2026-11-10', '09:31');

  assert.equal(isExpiredOnceSchedule(expired, now), true);
  assert.equal(isExpiredOnceSchedule(future, now), false);

  const imported = await s.importShortcuts([
    shortcutFor('expired', expired),
    shortcutFor('future', future),
  ], now);
  assert.deepEqual(imported.slice(-2).map((item) => item.schedule.enabled), [false, true]);
}));

test('watch conditions distinguish a match, a non-match, and a missing number', () => {
  assert.equal(evaluateWatchCondition({ kind: 'lte', value: 10000 }, 'price 9,500 won'), 'met');
  assert.equal(evaluateWatchCondition({ kind: 'lte', value: 10000 }, 'price 12,000 won'), 'unmet');
  assert.equal(evaluateWatchCondition({ kind: 'lte', value: 1000000 }, 'price 1,234,567 won'), 'unmet');
  assert.equal(evaluateWatchCondition({ kind: 'gte', value: 12345678 }, 'price 12,345,678 won'), 'met');
  assert.equal(evaluateWatchCondition({ kind: 'gte', value: 1.5 }, 'rating 1.6'), 'met');
  assert.equal(evaluateWatchCondition({ kind: 'lte', value: 10 }, 'sold out'), 'undetermined');
  assert.equal(evaluateWatchCondition({ kind: 'gte', value: 10 }, ''), 'undetermined');
  assert.equal(evaluateWatchCondition({ kind: 'absent' }, ''), 'met');
  assert.equal(evaluateWatchCondition({ kind: 'absent' }, 'in stock'), 'unmet');
  assert.equal(evaluateWatchCondition(null, 'anything'), 'met');
});

test('a watched selector reads only that element and fails when nothing matches', async () => {
  const tabs = {
    create: async () => ({ id: 1 }),
    get: async () => ({ id: 1, status: 'complete', url: 'https://example.com/a' }),
    remove: async () => {},
  };
  const options = { url: 'https://example.com/a', tabs, timeoutMs: 1000, pollMs: 1 };
  const readText = async (_tabId, selector) => runInNewContext(watchTextExpression(selector), {
    location: { href: 'https://example.com/a' },
    document: {
      body: { innerText: 'total 100,000 won' },
      querySelector: (query) => query === '.price' ? { innerText: 'price 9,000 won\nclock 12:00' } : null,
    },
  });
  await assert.rejects(
    readWatchedSnapshot({ ...options, selector: '.missing', readText }),
    (error) => error.watchReason === 'selector',
  );
  const snapshot = await readWatchedSnapshot({
    ...options,
    selector: '.price',
    phrase: 'won',
    readText,
  });
  assert.equal(snapshot.kept, 'price 9,000 won');
});

test('a watch condition needs a matching phrase and a known kind', () => withScheduler(async (s) => {
  const schedule = { enabled: true, type: 'watch', url: 'https://example.com/a', intervalMinutes: 30, mode: 'notify' };
  const shortcut = (extra) => ({ id: 'sc_cond', command: '/cond', prompt: 'run', schedule: { ...schedule, ...extra } });
  await assert.rejects(s.saveShortcut(shortcut({ condition: { kind: 'lte', value: 5 } }), at(10, 8)));
  await assert.rejects(s.saveShortcut(shortcut({ phrase: 'won', condition: { kind: 'bogus', value: 1 } }), at(10, 8)));
  await s.saveShortcut(shortcut({ phrase: 'won', selector: '.price', condition: { kind: 'lte', value: 5 } }), at(10, 8));
}));

test('toggling a watch off and back on with identical options isolates stale digest, run, and completion writes', () => withScheduler(async (s) => {
  const initialSchedule = watchSchedule({ mode: 'run' });
  await s.saveShortcut(shortcutFor('w', initialSchedule), at(10, 9, 0));
  await s.saveWatchDigest('w', 'before', initialSchedule);
  const [beforeToggle] = await s.getShortcuts(at(10, 9, 0));
  const [due] = await s.checkDueSchedules(at(10, 9, 0));
  assert.equal(await s.beginWatchRun('w', 'stale-after', beforeToggle.schedule, due.occurrenceTimestamp, 'before'), true);

  await s.setScheduleEnabled('w', false, at(10, 9, 5));
  await s.setScheduleEnabled('w', true, at(10, 9, 6));
  const [reEnabled] = await s.getShortcuts(at(10, 9, 6));
  const expectedResetTimestamp = at(10, 9, 6).getTime() - 30 * 60000;

  assert.equal(watchStateChanged(reEnabled.schedule, beforeToggle.schedule), true);
  assert.equal(reEnabled.lastDigest, undefined);
  assert.equal(reEnabled.watchRun, undefined);
  assert.equal(reEnabled.schedule.lastRunTimestamp, expectedResetTimestamp);

  assert.equal(await s.saveWatchDigest('w', 'stale-digest', beforeToggle.schedule), false);
  assert.equal(await s.beginWatchRun('w', 'stale-after-2', beforeToggle.schedule, due.occurrenceTimestamp, 'before'), false);
  assert.equal(await s.markWatchRunExecutionStarted('w', beforeToggle.schedule, due.occurrenceTimestamp), false);
  assert.equal(await s.finishWatchRun('w', beforeToggle.schedule, due.occurrenceTimestamp, false), false);
  assert.equal(await s.markWatchExecuted(due, at(10, 9, 10)), false);

  let [afterStaleCalls] = await s.getShortcuts(at(10, 9, 10));
  assert.equal(afterStaleCalls.lastDigest, undefined);
  assert.equal(afterStaleCalls.schedule.lastRunTimestamp, expectedResetTimestamp);

  assert.equal(await s.saveWatchDigest('w', 'new-baseline', reEnabled.schedule), true);
  const [newDue] = await s.checkDueSchedules(at(10, 9, 11));
  assert.equal(await s.markWatchExecuted(newDue, at(10, 9, 11)), true);
  [afterStaleCalls] = await s.getShortcuts(at(10, 9, 11));
  assert.equal(afterStaleCalls.lastDigest, 'new-baseline');
  assert.equal(afterStaleCalls.schedule.lastRunTimestamp, at(10, 9, 11).getTime());

  await s.saveShortcut({ id: 'w', command: '/w', title: '제목 변경', schedule: watchSchedule({ mode: 'run' }) }, at(10, 9, 12));
  const [afterTitleEdit] = await s.getShortcuts(at(10, 9, 12));
  assert.equal(afterTitleEdit.lastDigest, 'new-baseline');
  assert.equal(afterTitleEdit.schedule.watchGeneration, reEnabled.schedule.watchGeneration);
  assert.equal(watchStateChanged(afterTitleEdit.schedule, reEnabled.schedule), false);
}));

test('a title edit does not invalidate a due watch, but the same occurrence cannot complete twice', () => withScheduler(async (s) => {
  await s.saveShortcut(shortcutFor('w', watchSchedule()), at(10, 9));
  const [due] = await s.checkDueSchedules(at(10, 9));
  await s.saveShortcut({ id: 'w', command: '/w', title: '새 제목', schedule: watchSchedule() }, at(10, 9, 1));

  assert.equal(await s.markWatchExecuted(due, at(10, 9, 2)), true);
  assert.equal(await s.markWatchExecuted(due, at(10, 10)), false);
  const [next] = await s.checkDueSchedules(at(10, 10));
  assert.equal(next.occurrenceTimestamp, at(10, 9, 32).getTime());
}));

test('deleting and recreating a watch with the same ID and due time rejects old writes', () => withScheduler(async (s) => {
  const now = at(10, 9);
  await s.saveShortcut(shortcutFor('w', watchSchedule()), now);
  const [oldDue] = await s.checkDueSchedules(now);
  await s.deleteShortcut('w');
  await s.saveShortcut(shortcutFor('w', { ...oldDue.schedule }), now);
  const [newDue] = await s.checkDueSchedules(now);

  assert.equal(newDue.occurrenceTimestamp, oldDue.occurrenceTimestamp);
  assert.equal(await s.saveWatchDigest('w', 'old baseline', oldDue.schedule), false);
  assert.equal(await s.markWatchExecuted(oldDue, now), false);
  assert.equal(await s.saveWatchDigest('w', 'new baseline', newDue.schedule), true);
  assert.equal(await s.markWatchExecuted(newDue, now), true);
  const [saved] = await s.getShortcuts(now);
  assert.equal(saved.lastDigest, 'new baseline');
}));

test('importing a watch discards watchGeneration and assigns a fresh generation', () => withScheduler(async (s) => {
  const now = at(10, 9);
  await s.saveShortcut(shortcutFor('w', watchSchedule()), now);
  const [existing] = await s.checkDueSchedules(now);
  assert.ok(existing.schedule.watchGeneration);

  const importedSchedule = { ...existing.schedule, watchGeneration: 'imported-stale-gen' };
  const list = await s.importShortcuts([shortcutFor('w', importedSchedule)], at(10, 9, 5));
  const imported = list.at(-1);

  assert.notEqual(imported.id, existing.id);
  assert.ok(imported.schedule.watchGeneration);
  assert.notEqual(imported.schedule.watchGeneration, 'imported-stale-gen');
  assert.notEqual(imported.schedule.watchGeneration, existing.schedule.watchGeneration);
  assert.equal(await s.saveWatchDigest(imported.id, 'stale digest', importedSchedule), false);
  assert.equal(await s.markWatchExecuted({ ...imported, schedule: importedSchedule }, at(10, 9, 6)), false);
  assert.equal(await s.saveWatchDigest(imported.id, 'fresh digest', imported.schedule), true);
}));

test('a slow watch check that crosses into the next interval still completes its due occurrence', () => withScheduler(async (s) => {
  await s.saveShortcut(shortcutFor('w', watchSchedule({ intervalMinutes: 30 })), at(10, 9, 0));
  const [due] = await s.checkDueSchedules(at(10, 9, 0));

  const completedAt = at(10, 10, 15);
  assert.equal(await s.markWatchExecuted(due, completedAt), true);
  const [saved] = await s.getShortcuts(completedAt);
  assert.equal(saved.schedule.lastRunTimestamp, completedAt.getTime());
}));

test('markShortcutExecutedForTest rejects unknown shortcut IDs and shortcuts without a schedule', () => withScheduler(async (s) => {
  await assert.rejects(
    markShortcutExecutedForTest(s, 'missing_id', at(10, 9, 0)),
    { message: 'Scheduled shortcut not found: missing_id' },
  );

  await globalThis.chrome.storage.local.set({
    savedShortcuts: [{ id: 'plain', command: '/plain', title: 'plain', prompt: 'run plain' }],
  });
  await assert.rejects(
    markShortcutExecutedForTest(s, 'plain', at(10, 9, 0)),
    { message: 'Scheduled shortcut not found: plain' },
  );
}));

for (const staleTimestamp of [at(9, 9).getTime(), 'invalid']) {
  test(`saving a stale schedule edit preserves the latest execution (${staleTimestamp})`, () => withScheduler(async (s) => {
    await s.saveShortcut(shortcutFor('daily', { enabled: true, type: 'daily', time: '09:00' }), at(10, 8));
    const [stale] = await s.getShortcuts(at(10, 8));
    await markShortcutExecutedForTest(s, stale.id, at(10, 9));
    await s.saveShortcut({ ...stale, schedule: { ...stale.schedule, enabled: false, lastRunTimestamp: staleTimestamp } }, at(10, 9, 1));
    const [disabled] = await s.getShortcuts(at(10, 9, 1));
    assert.equal(disabled.schedule.lastRunTimestamp, at(10, 9).getTime());
    await s.saveShortcut({ ...disabled, schedule: { ...disabled.schedule, enabled: true } }, at(11, 10));
    const [enabled] = await s.getShortcuts(at(11, 10));
    assert.equal(enabled.schedule.lastRunTimestamp, at(11, 9).getTime());
    assert.deepEqual(await dueIds(s, at(11, 10)), []);
    assert.deepEqual(await dueIds(s, at(12, 9)), ['daily']);
  }));
}
