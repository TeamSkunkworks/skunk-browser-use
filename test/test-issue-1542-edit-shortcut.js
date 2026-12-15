import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DuplicateShortcutError, SchedulerManager } from '../extension/schedule/scheduler.js';

function createMemoryStorage(initial = {}) {
  const store = { ...initial };
  return {
    store,
    api: {
      storage: {
        local: {
          async get(keys) {
            if (Array.isArray(keys)) {
              const result = {};
              for (const key of keys) {
                if (key in store) result[key] = structuredClone(store[key]);
              }
              return result;
            }
            if (typeof keys === 'string') {
              return keys in store ? { [keys]: structuredClone(store[keys]) } : {};
            }
            return structuredClone(store);
          },
          async set(items) {
            for (const [key, value] of Object.entries(items)) {
              store[key] = structuredClone(value);
            }
          },
        },
      },
    },
  };
}

test('sidepanel exposes shortcut edit and cancel controls wired to existing shortcut id', () => {
  const html = fs.readFileSync(new URL('../extension/sidepanel.html', import.meta.url), 'utf8');
  const js = fs.readFileSync(new URL('../extension/sidepanel.js', import.meta.url), 'utf8');

  assert.match(html, /id="schedFormTitle"/);
  assert.match(html, /id="btnCancelShortcut"/);
  assert.match(html, /id="btnCreateShortcut"/);

  assert.match(js, /class="btn btn-secondary btn-sm btn-edit"/);
  assert.match(js, /startEditShortcut\(item\)/);
  assert.match(js, /\.\.\.\(targetShortcutId \? \{ id: targetShortcutId \} : \{\}\)/);
  assert.match(js, /btnCancelShortcut\.onclick = resetShortcutForm/);
  assert.match(js, /if \(editingShortcutId === item\.id\) resetShortcutForm\(\)/);
  assert.match(js, /editingScheduleState = item\.schedule/);
  assert.match(js, /const targetShortcutId = editingShortcutId;/);
  assert.match(js, /const preserveSchedule = sType === 'none' && Boolean\(targetShortcutId && targetScheduleState\)/);
  assert.match(js, /preserveSchedule \? targetScheduleState\.maxTokens/);
  assert.match(js, /preserveSchedule \? targetScheduleState\.closeTabsOnSuccess/);
  assert.match(js, /preserveSchedule \? targetScheduleState\.notifyOnChangeOnly/);
  assert.match(js, /preserveSchedule \? targetScheduleState\.saveOnComplete/);
  assert.match(js, /latestConfirmRisky && latestEditingShortcut\?\.allowRisky === true/);
  assert.match(js, /toggle\.disabled = savingShortcut \|\| row\.dataset\.shortcutId === editingShortcutId/);
  assert.match(js, /if \(savingShortcut \|\| editingShortcutId === item\.id\) return;/);
  assert.match(js, /if \(savingShortcut\) return;/);
  assert.match(js, /async function openShortcutForm\([\s\S]*?if \(savingShortcut\) return;/);
  assert.match(js, /await scheduler\.withShortcutLock\(async \(\) => \{[\s\S]*?chrome\.storage\.local\.get\('confirmRiskyActions'\)[\s\S]*?scheduler\.readShortcutsBody\(\)[\s\S]*?scheduler\.saveShortcutBody\(/);
});

test('editing an existing shortcut preserves id, createdAt, and scheduled run record links', async () => {
  const prevChrome = globalThis.chrome;
  const mem = createMemoryStorage();
  globalThis.chrome = mem.api;

  try {
    const scheduler = new SchedulerManager();
    const t0 = new Date(2026, 4, 10, 8, 0, 0, 0);
    await scheduler.saveShortcut({
      command: '/daily-check',
      title: '일일 점검',
      prompt: '{{site|example.com}} 상태 확인',
      schedule: { enabled: true, type: 'daily', time: '09:00' },
    }, t0);

    const [created] = await scheduler.getShortcuts(t0);
    assert.ok(created.id);
    const originalId = created.id;
    const originalCreatedAt = created.createdAt;

    const runAt0900 = new Date(2026, 4, 10, 9, 0, 0, 0);
    await globalThis.chrome.storage.local.set({
      scheduledRunRecords: [{
        id: originalId,
        occurrenceTimestamp: runAt0900.getTime(),
        status: 'completed',
        shortcutCreatedAt: originalCreatedAt,
        threadId: 'thread-1',
      }],
    });

    const editAt1030 = new Date(2026, 4, 10, 10, 30, 0, 0);
    await scheduler.saveShortcut({
      id: originalId,
      command: '/daily-check',
      title: '일일 점검 수정',
      prompt: '{{site|shop.example.com}} 재고와 상태 확인',
      schedule: { enabled: true, type: 'daily', time: '10:00' },
    }, editAt1030);

    const list = await scheduler.getShortcuts(editAt1030);
    assert.equal(list.length, 1);
    assert.equal(list[0].id, originalId);
    assert.equal(list[0].createdAt, originalCreatedAt);
    assert.equal(list[0].command, '/daily-check');
    assert.equal(list[0].title, '일일 점검 수정');
    assert.equal(list[0].prompt, '{{site|shop.example.com}} 재고와 상태 확인');
    assert.equal(list[0].schedule.time, '10:00');

    const records = await scheduler.getScheduledRunRecords();
    assert.equal(records.length, 1);
    assert.equal(records[0].id, originalId);
    assert.equal(records[0].threadId, 'thread-1');
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test('changing daily schedule from 09:00 to 10:00 does not backfill occurrence before save', async () => {
  const prevChrome = globalThis.chrome;
  const mem = createMemoryStorage();
  globalThis.chrome = mem.api;

  try {
    const scheduler = new SchedulerManager();
    const createdAt = new Date(2026, 4, 10, 8, 0, 0, 0);
    await scheduler.saveShortcut({
      command: '/morning',
      title: '아침 점검',
      prompt: '대시보드 확인',
      schedule: { enabled: true, type: 'daily', time: '09:00' },
    }, createdAt);

    const [item] = await scheduler.getShortcuts(createdAt);

    const at0900 = new Date(2026, 4, 10, 9, 0, 0, 0);
    const dueAt0900 = await scheduler.checkDueSchedules(at0900);
    assert.equal(dueAt0900.length, 1);
    await scheduler.markExecuted(item.id, dueAt0900[0].occurrenceTimestamp);

    const editAt1030 = new Date(2026, 4, 10, 10, 30, 0, 0);
    await scheduler.saveShortcut({
      id: item.id,
      command: '/morning',
      title: '아침 점검',
      prompt: '대시보드 확인',
      schedule: { enabled: true, type: 'daily', time: '10:00' },
    }, editAt1030);

    const dueRightAfterEdit = await scheduler.checkDueSchedules(editAt1030);
    assert.equal(dueRightAfterEdit.length, 0);

    const nextDay0959 = new Date(2026, 4, 11, 9, 59, 0, 0);
    assert.equal((await scheduler.checkDueSchedules(nextDay0959)).length, 0);

    const nextDay1000 = new Date(2026, 4, 11, 10, 0, 0, 0);
    const dueNextDay = await scheduler.checkDueSchedules(nextDay1000);
    assert.equal(dueNextDay.length, 1);
    assert.equal(dueNextDay[0].id, item.id);
    assert.equal(dueNextDay[0].occurrenceTimestamp, nextDay1000.getTime());
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test('editing a shortcut to another existing command still throws DuplicateShortcutError', async () => {
  const prevChrome = globalThis.chrome;
  const mem = createMemoryStorage();
  globalThis.chrome = mem.api;

  try {
    const scheduler = new SchedulerManager();
    const now = new Date(2026, 4, 10, 8, 0, 0, 0);
    await scheduler.saveShortcut({
      command: '/first',
      title: '첫 번째',
      prompt: '첫 목표',
      schedule: { enabled: false, type: 'daily', time: '09:00' },
    }, now);
    await scheduler.saveShortcut({
      command: '/second',
      title: '두 번째',
      prompt: '둘째 목표',
      schedule: { enabled: false, type: 'daily', time: '09:00' },
    }, now);

    const list = await scheduler.getShortcuts(now);
    const second = list.find((item) => item.command === '/second');

    await assert.rejects(
      () => scheduler.saveShortcut({
        id: second.id,
        command: '/first',
        title: '중복 시도',
        prompt: '둘째 목표',
        schedule: { enabled: false, type: 'daily', time: '09:00' },
      }, now),
      DuplicateShortcutError,
    );
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test('withShortcutLock prevents restoring allowRisky when setConfirmRiskyActions(false) runs concurrently', async () => {
  const prevChrome = globalThis.chrome;
  const mem = createMemoryStorage({ confirmRiskyActions: true });
  globalThis.chrome = mem.api;

  try {
    const scheduler = new SchedulerManager();
    const now = new Date(2026, 4, 10, 8, 0, 0, 0);
    await scheduler.saveShortcut({
      command: '/risky-check',
      title: '위험 작업 확인',
      prompt: '목표',
      allowRisky: true,
      schedule: { enabled: false, type: 'daily', time: '09:00' },
    }, now);

    const [created] = await scheduler.getShortcuts(now);
    assert.equal(created.allowRisky, true);

    const disablePromise = scheduler.setConfirmRiskyActions(false);
    const savePromise = scheduler.withShortcutLock(async () => {
      const stored = await globalThis.chrome.storage.local.get('confirmRiskyActions');
      const latestConfirmRisky = stored.confirmRiskyActions !== false;
      const latest = (await scheduler.readShortcutsBody(now)).find((item) => item.id === created.id);
      await scheduler.saveShortcutBody({
        id: created.id,
        command: created.command,
        title: '수정된 제목',
        prompt: created.prompt,
        allowRisky: latestConfirmRisky && latest?.allowRisky === true,
        schedule: created.schedule,
      }, now);
    });

    await Promise.all([disablePromise, savePromise]);
    const [updated] = await scheduler.getShortcuts(now);
    assert.equal(updated.title, '수정된 제목');
    assert.equal(updated.allowRisky, undefined);
  } finally {
    globalThis.chrome = prevChrome;
  }
});
