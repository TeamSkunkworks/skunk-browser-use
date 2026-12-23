import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DuplicateShortcutError, SchedulerManager } from '../extension/schedule/scheduler.js';
import { markShortcutExecutedForTest } from './test-helpers.js';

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

import { createSettingsController } from '../extension/settings/settings-controller.js';
import { createSidepanelState } from '../extension/ui/sidepanel-state.js';

function createStubElement(extra = {}) {
  return {
    value: '',
    textContent: '',
    checked: false,
    disabled: false,
    className: '',
    dataset: {},
    classList: {
      add() {},
      remove() {},
      toggle() {},
      contains: () => true,
    },
    setAttribute() {},
    focus() {},
    scrollIntoView() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    ...extra,
  };
}

test('settings controller exposes shortcut edit and cancel controls preserving id and schedule state', (t) => {
  const prevDocument = globalThis.document;
  globalThis.document = { querySelectorAll: () => [], querySelector: () => null };
  t.after(() => { globalThis.document = prevDocument; });

  const html = fs.readFileSync(new URL('../extension/sidepanel.html', import.meta.url), 'utf8');
  assert.match(html, /id="schedFormTitle"/);
  assert.match(html, /id="btnCancelShortcut"/);
  assert.match(html, /id="btnCreateShortcut"/);

  const state = createSidepanelState();
  const dom = new Proxy({}, {
    get(target, prop) {
      if (!(prop in target)) target[prop] = createStubElement();
      return target[prop];
    },
  });
  const settingsController = createSettingsController({
    state,
    dom,
    services: {
      scheduler: { getShortcuts: async () => [], getScheduledRunRecords: async () => [] },
    },
    api: {
      describeSchedule: () => '',
      renderGrokAvailability() {},
      renderAgentModels() {},
      renderAgentSettingAvailability() {},
      renderModelScreenAvailability() {},
      syncSaveFileFirstUseHint() {},
    },
  });

  const item = {
    id: 'shortcut-1',
    command: '/daily-check',
    title: '일일 점검',
    prompt: '상태 확인',
    schedule: {
      type: 'daily',
      time: '09:00',
      enabled: true,
      closeTabsOnSuccess: true,
      notifyOnChangeOnly: true,
      saveOnComplete: true,
    },
  };

  settingsController.startEditShortcut(item, 7);
  assert.equal(state.editingShortcutId, 'shortcut-1');
  assert.deepEqual(state.editingScheduleState.schedule, item.schedule);
  assert.equal(dom.schedCmd.value, '/daily-check');
  assert.equal(dom.schedTitle.value, '일일 점검');
  assert.equal(dom.schedPrompt.value, '상태 확인');

  settingsController.resetShortcutForm();
  assert.equal(state.editingShortcutId, null);
  assert.equal(state.editingScheduleState, null);
  assert.equal(dom.schedCmd.value, '');

  state.savingShortcut = true;
  settingsController.startEditShortcut(item, 8);
  assert.equal(state.editingShortcutId, null);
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
      maxTokens: 5000,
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
    assert.equal(list[0].maxTokens, 5000);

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
    await markShortcutExecutedForTest(scheduler, item.id, dueAt0900[0].occurrenceTimestamp);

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

for (const order of ['save first', 'save while off', 'save after re-enable']) {
  test(`a pending shortcut save cannot restore a revoked approval: ${order}`, async (t) => {
    const previous = globalThis.chrome;
    const mem = createMemoryStorage();
    globalThis.chrome = mem.api;
    t.after(() => { globalThis.chrome = previous; });
    const editingPanel = new SchedulerManager();
    const settingsPanel = new SchedulerManager();
    const now = new Date(2026, 4, 10, 8);
    const [created] = await editingPanel.saveShortcut({
      command: '/risky-check',
      prompt: '목표',
      allowRisky: true,
      schedule: { enabled: true, type: 'daily', time: '09:00' },
    }, now);
    assert.equal(created.allowRisky, true);

    const approvalEpoch = mem.store.riskyApprovalEpoch;
    const save = () => editingPanel.saveShortcut({ ...created, title: '수정된 제목' }, now, approvalEpoch);
    if (order === 'save first') {
      await Promise.all([save(), settingsPanel.setConfirmRiskyActions(false)]);
    } else if (order === 'save while off') {
      const disable = settingsPanel.setConfirmRiskyActions(false);
      const [updated] = await save();
      await disable;
      assert.equal(updated.allowRisky, undefined);

      const [attempted] = await editingPanel.saveShortcut(created, now, mem.store.riskyApprovalEpoch);
      assert.equal(attempted.allowRisky, undefined);
      await save();
    } else {
      await Promise.all([
        settingsPanel.setConfirmRiskyActions(false),
        settingsPanel.setConfirmRiskyActions(true),
        save(),
      ]);
    }
    await settingsPanel.setConfirmRiskyActions(true);

    const [updated] = await editingPanel.getShortcuts(now);
    assert.equal(updated.title, '수정된 제목');
    assert.equal(updated.schedule.enabled, true);
    assert.equal(updated.allowRisky, undefined);

    const [reviewed] = await editingPanel.saveShortcut({
      ...updated, allowRisky: true,
    }, now, mem.store.riskyApprovalEpoch);
    assert.equal(reviewed.allowRisky, true);
  });
}
