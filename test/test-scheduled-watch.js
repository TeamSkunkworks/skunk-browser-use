import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import { createScheduledRunner } from '../extension/schedule/scheduled-runner.js';
import { readWatchedSnapshot, watchDigest, watchTextExpression } from '../extension/schedule/scheduled-watch.js';
import { createScheduledWatchTabRegistry } from '../extension/schedule/scheduled-watch-tabs.js';
import { buildSettingsExport } from '../extension/settings/settings-transfer.js';

const flush = async () => {
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

function fakeTabs(finalUrl, status = 'complete') {
  const removed = [];
  return {
    removed,
    async create({ url }) {
      return { id: 7, url };
    },
    async get() {
      return { id: 7, status, url: finalUrl };
    },
    async remove(id) {
      removed.push(id);
    },
  };
}

async function withRuntime(run) {
  const previous = globalThis.chrome;
  const sent = [];
  globalThis.chrome = { runtime: { sendMessage: (message) => { sent.push(message); return Promise.resolve(); } } };
  try {
    await run(sent);
  } finally {
    globalThis.chrome = previous;
  }
}

const digestOf = (text = 'header\nprice: 10') => watchDigest(text, 'price');

const watchShortcut = (schedulePatch = {}, patch = {}) => ({
  id: 'watch-1',
  title: '가격 감시',
  occurrenceTimestamp: Date.UTC(2026, 10, 10, 9),
  prompt: '가격을 정리해 줘',
  schedule: {
    enabled: true,
    type: 'watch',
    url: 'https://example.com/news',
    phrase: 'price',
    intervalMinutes: 30,
    mode: 'notify',
    ...schedulePatch,
  },
  ...patch,
});

const watchPage = (text, url = 'https://example.com/news') => ({ url, text });

function watchRunner({ saved = [], submit = () => {}, digestText = 'header\nprice: 10', tabs = fakeTabs('https://example.com/news'), readWatchedText = async () => watchPage(digestText), saveWatchDigest = async (id, digest) => { saved.push({ id, digest }); return true; }, onFinished = () => {}, onStarted, notifyWatchResult, reloadStoredShortcut, markWatchRunExecutionStarted } = {}) {
  const pendingRuns = new Map();
  return createScheduledRunner({
    locks: null,
    submit,
    tabs,
    readWatchedText,
    reloadStoredShortcut,
    saveWatchDigest,
    onFinished,
    onStarted,
    beginWatchRun: async (id, digest, watch, occurrenceTimestamp, previousDigest) => {
      if (!(await saveWatchDigest(id, digest, watch))) return false;
      pendingRuns.set(id, { occurrenceTimestamp, previousDigest, executionStarted: false });
      return true;
    },
    markWatchRunExecutionStarted: markWatchRunExecutionStarted || (async (id, _watch, occurrenceTimestamp) => {
      const run = pendingRuns.get(id);
      if (!run || run.occurrenceTimestamp !== occurrenceTimestamp) return false;
      run.executionStarted = true;
      return true;
    }),
    finishWatchRun: async (id, watch, occurrenceTimestamp, didStart) => {
      const run = pendingRuns.get(id);
      if (!run || run.occurrenceTimestamp !== occurrenceTimestamp) return false;
      pendingRuns.delete(id);
      return run.executionStarted && didStart !== false ? true : saveWatchDigest(id, run.previousDigest, watch);
    },
    notifyWatchResult,
  });
}

const runAccepted = (runner, shortcut) => new Promise((resolve) => runner.run(shortcut, resolve));

test('watch digest keeps only lines with the phrase and matches case-sensitively', () => {
  assert.equal(watchDigest('header 1\nprice: 10\nfooter', 'price'), watchDigest('price: 10', 'price'));
  assert.equal(watchDigest('header 2\nprice: 10\nfooter', 'price'), watchDigest('price: 10', 'price'));
  assert.notEqual(watchDigest('Price: 10', 'price'), watchDigest('price: 10', 'price'));
  assert.notEqual(watchDigest('header 1'), watchDigest('header 2'));
});

test('watch read digests the loaded page and closes its tab without URL.canParse', async (t) => {
  const canParse = Object.getOwnPropertyDescriptor(URL, 'canParse');
  if (canParse) {
    delete URL.canParse;
    t.after(() => Object.defineProperty(URL, 'canParse', canParse));
  }
  const tabs = fakeTabs('https://example.com/news');
  const lifecycle = [];
  const created = [];
  const { digest } = await readWatchedSnapshot({
    url: 'https://example.com/news',
    phrase: 'price',
    tabs,
    createTab: async (url) => {
      created.push(url);
      return tabs.create({ url, active: false });
    },
    onTabRemoved: async (id) => lifecycle.push(['removed', id]),
    readText: async () => watchPage('header\nprice: 10', 'https://example.com/latest'),
  });
  assert.equal(digest, digestOf());
  assert.deepEqual(lifecycle, [['removed', 7]]);
  assert.deepEqual(created, ['https://example.com/news']);
  assert.deepEqual(tabs.removed, [7]);
});

test('watch waits for navigation when the initial blank tab reports complete', async () => {
  const tabs = fakeTabs('https://example.com/news');
  let calls = 0;
  tabs.get = async () => ({ id: 7, status: 'complete', url: ++calls === 1 ? 'about:blank' : 'https://example.com/news' });
  const { digest } = await readWatchedSnapshot({ url: 'https://example.com/news', phrase: 'price', tabs, readText: async () => watchPage('price: 10'), pollMs: 0 });
  assert.equal(digest, digestOf('price: 10'));
  assert.equal(calls, 2);
  assert.deepEqual(tabs.removed, [7]);
});

test('watch waits for the marker page and pending navigation before reading', async () => {
  const tabs = fakeTabs('https://example.com/news');
  const states = [
    { url: 'chrome-extension://test/scheduled-watch-tab.html?token=123' },
    { url: 'https://example.com/old', pendingUrl: 'https://example.com/news' },
    { url: 'https://example.com/news' },
  ];
  let calls = 0;
  tabs.get = async () => ({ id: 7, status: 'complete', ...states[calls++] });
  const { digest } = await readWatchedSnapshot({
    url: 'https://example.com/news',
    tabs,
    createTab: async () => ({ id: 7 }),
    readText: async () => {
      assert.equal(calls, 3);
      return watchPage('price: 10');
    },
    pollMs: 0,
  });
  assert.equal(digest, watchDigest('price: 10'));
  assert.deepEqual(tabs.removed, [7]);
});

test('watch times out if the marker page never navigates', async () => {
  const tabs = fakeTabs('chrome-extension://test/scheduled-watch-tab.html?token=123');
  let read = false;
  await assert.rejects(readWatchedSnapshot({
    url: 'https://example.com/news',
    tabs,
    readText: async () => { read = true; },
    timeoutMs: 10,
    pollMs: 1,
  }), { watchReason: 'timeout' });
  assert.equal(read, false);
  assert.deepEqual(tabs.removed, [7]);
});
test('watch tab ownership is limited to tracked tabs and closed panel owners', async () => {
  const store = {};
  const liveOwners = new Set([1, 2, 3]);
  const openTabs = new Set([101, 102, 103, 201]);
  const removed = [];
  const storage = {
    async get(key) {
      return { [key]: structuredClone(store[key] || []) };
    },
    async set(items) {
      Object.assign(store, structuredClone(items));
    },
  };
  const tabs = {
    async get(tabId) {
      if (!openTabs.has(tabId)) throw new Error('missing');
      return { id: tabId };
    },
    async remove(tabId) {
      removed.push(tabId);
      openTabs.delete(tabId);
    },
  };
  const createRegistry = () => createScheduledWatchTabRegistry({
    storage,
    tabs,
    isOwnerActive: async (ownerTabId) => liveOwners.has(ownerTabId),
  });
  const registry = createRegistry();
  assert.equal(await registry.register(201, 4), false);
  await registry.register(101, 1);
  await registry.register(102, 2);
  await registry.register(103, 3);
  liveOwners.delete(1);
  await registry.cleanup(1);
  assert.deepEqual(removed, [101]);
  assert.deepEqual(store.scheduledWatchTabs, [{ tabId: 102, ownerTabId: 2 }, { tabId: 103, ownerTabId: 3 }]);

  const restarted = createRegistry();
  liveOwners.delete(3);
  await restarted.cleanup();
  assert.deepEqual(removed, [101, 103]);
  liveOwners.delete(2);
  await restarted.cleanup(2);
  assert.deepEqual(removed, [101, 103, 102]);
  assert.deepEqual(store.scheduledWatchTabs, []);
  assert.equal(openTabs.has(201), true);
});

test('watch read rejects a non-text result instead of digesting it', async () => {
  const tabs = fakeTabs('https://example.com/news');
  await assert.rejects(
    readWatchedSnapshot({ url: 'https://example.com/news', tabs, readText: async () => ({ ok: false }) }),
    /본문을 읽지/,
  );
});

test('watch read rejects a malformed snapshot URL and closes its tab', async () => {
  const tabs = fakeTabs('https://example.com/news');
  await assert.rejects(
    readWatchedSnapshot({ url: 'https://example.com/news', tabs, readText: async () => watchPage('price: 10', 'not a URL') }),
    { watchReason: 'unreadable' },
  );
  assert.deepEqual(tabs.removed, [7]);
});

test('watch read rejects a page redirected to another host and still closes its tab', async () => {
  const tabs = fakeTabs('https://elsewhere.example.org/');
  let read = false;
  await assert.rejects(
    readWatchedSnapshot({
      url: 'https://example.com/news',
      tabs,
      readText: async () => {
        read = true;
        return watchPage('x');
      },
    }),
    { watchReason: 'redirect' },
  );
  assert.equal(read, false);
  assert.deepEqual(tabs.removed, [7]);
});

test('watch read rejects an HTTPS downgrade before reading the page', async () => {
  const tabs = fakeTabs('http://example.com/news');
  let read = false;
  await assert.rejects(
    readWatchedSnapshot({
      url: 'https://example.com/news',
      tabs,
      readText: async () => {
        read = true;
        return watchPage('price: 20');
      },
    }),
    { watchReason: 'redirect' },
  );
  assert.equal(read, false);
  assert.deepEqual(tabs.removed, [7]);
});

test('watch read rejects a port change after load and closes its tab', async () => {
  const url = 'https://example.com:8443/news';
  const tabs = fakeTabs(url);
  await assert.rejects(
    readWatchedSnapshot({ url, tabs, readText: async () => watchPage('price: 20', 'https://example.com:9443/news') }),
    { watchReason: 'redirect' },
  );
  assert.deepEqual(tabs.removed, [7]);
});

test('watch read fails when the page never finishes loading and closes its tab', async () => {
  const tabs = fakeTabs('https://example.com/news', 'loading');
  await assert.rejects(
    readWatchedSnapshot({ url: 'https://example.com/news', tabs, readText: async () => watchPage(''), timeoutMs: 0 }),
    /제때 열리지/,
  );
  assert.deepEqual(tabs.removed, [7]);
});

test('first watch check saves the baseline without notifying', async () => {
  const saved = [];
  await withRuntime(async (sent) => {
    const accepted = await runAccepted(watchRunner({ saved }), watchShortcut());
    await flush();
    assert.deepEqual(accepted, { accepted: true });
    assert.deepEqual(saved, [{ id: 'watch-1', digest: digestOf() }]);
    assert.deepEqual(sent, []);
  });
});

test('an unchanged digest stays silent and keeps the stored baseline', async () => {
  const saved = [];
  let submitted = false;
  await withRuntime(async (sent) => {
    await runAccepted(watchRunner({ saved, submit: () => { submitted = true; } }), watchShortcut({}, { lastDigest: digestOf() }));
    await flush();
    assert.deepEqual(saved, []);
    assert.deepEqual(sent, []);
    assert.equal(submitted, false);
  });
});

test('notify mode saves the digest and sends the change to the accepting tab', async () => {
  const saved = [];
  await withRuntime(async (sent) => {
    const runner = watchRunner({ saved, digestText: 'header\nprice: 20' });
    await new Promise((resolve) => runner.run(watchShortcut({}, { lastDigest: digestOf() }), resolve, 19));
    await flush();
    assert.deepEqual(saved, [{ id: 'watch-1', digest: digestOf('header\nprice: 20') }]);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].outcome, 'changed');
    assert.equal(sent[0].title, '가격 감시');
    assert.equal(sent[0].shortcutId, 'watch-1');
    assert.equal(sent[0].tabId, 19);
    assert.equal(sent[0].watchCheck, true);
    assert.equal(sent[0].threadId, null);
  });
});

test('a failed watch notification keeps the old digest so the next check retries the change', async () => {
  const saved = [];
  const events = [];
  let notificationAvailable = false;
  const runner = watchRunner({
    saved,
    digestText: 'header\nprice: 20',
    saveWatchDigest: async (id, digest) => {
      events.push('save');
      saved.push({ id, digest });
      return true;
    },
    notifyWatchResult: async ({ outcome }) => {
      events.push(`notify:${outcome}`);
      return notificationAvailable;
    },
  });
  const shortcut = watchShortcut({}, { lastDigest: digestOf() });

  assert.equal(await runner.checkNotifyWatch(shortcut), true);
  assert.deepEqual(saved, []);
  assert.deepEqual(events, ['notify:changed']);

  notificationAvailable = true;
  assert.equal(await runner.checkNotifyWatch(shortcut), true);
  assert.deepEqual(saved, [{ id: 'watch-1', digest: digestOf('header\nprice: 20') }]);
  assert.deepEqual(events, ['notify:changed', 'notify:changed', 'save']);
});

for (const firstRead of ['success', 'error']) {
  test(`a failed settings reload after a page read (${firstRead}) leaves the watch retryable`, async () => {
    const shortcut = watchShortcut({}, { lastDigest: digestOf() });
    const text = 'header\nprice: 20';
    const saved = [];
    const notifications = [];
    let reads = 0;
    let reloads = 0;
    const runner = watchRunner({
      saved,
      readWatchedText: async () => {
        if (++reads === 1 && firstRead === 'error') throw new Error('page read failed');
        return watchPage(text);
      },
      reloadStoredShortcut: async () => {
        if (++reloads === 1) throw new Error('storage temporarily unavailable');
        return shortcut;
      },
      notifyWatchResult: async ({ outcome }) => { notifications.push(outcome); },
    });

    assert.equal(await runner.checkNotifyWatch(shortcut), false);
    assert.deepEqual(notifications, []);
    assert.deepEqual(saved, []);

    assert.equal(await runner.checkNotifyWatch(shortcut), true);
    assert.deepEqual(notifications, ['changed']);
    assert.deepEqual(saved, [{ id: shortcut.id, digest: digestOf(text) }]);
  });
}

test('the notify-only watch check never submits a goal and rejects run-mode watches', async () => {
  const saved = [];
  const submitted = [];
  await withRuntime(async (sent) => {
    const runner = watchRunner({
      saved,
      digestText: 'header\nprice: 20',
      submit: (...args) => submitted.push(args),
    });
    assert.equal(await runner.checkNotifyWatch(watchShortcut({}, { lastDigest: digestOf() })), true);
    assert.equal(await runner.checkNotifyWatch(watchShortcut({ mode: 'run' }, { lastDigest: digestOf() })), false);
    await flush();
    assert.deepEqual(submitted, []);
    assert.deepEqual(saved, [{ id: 'watch-1', digest: digestOf('header\nprice: 20') }]);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].outcome, 'changed');
  });
});

test('run mode submits the goal on change without replaying saved paths', async () => {
  const replayPath = {
    version: 2,
    steps: [{
      before: { url: 'https://example.com/task', digest: '0'.repeat(64) },
      after: { url: 'https://example.com/task', digest: '0'.repeat(64) },
      action: { action: 'type', inputSlot: 'input_1' },
      target: { role: 'textbox', name: 'Search', label: '', region: '', type: 'text', href: '' },
    }],
  };
  const saved = [];
  const submits = [];
  await withRuntime(async (sent) => {
    const runner = watchRunner({
      saved,
      digestText: 'header\nprice: 20',
      submit: async (text, opts) => {
        submits.push({ text, opts });
        await opts.onExecutionStarted();
      },
    });
    await runAccepted(runner, watchShortcut({ mode: 'run' }, {
      lastDigest: digestOf(),
      allowRisky: true,
      prompt: '가격을 정리해 줘 {{input_1|오늘}}',
      replayPath,
    }));
    await flush();
    assert.equal(submits.length, 1);
    assert.equal(submits[0].text, '가격을 정리해 줘 오늘\n\n감시 대상 페이지 주소: https://example.com/news');
    assert.equal(submits[0].opts.isScheduled, true);
    assert.equal(submits[0].opts.shortcutId, 'watch-1');
    assert.equal(submits[0].opts.allowRisky, true);
    assert.equal(submits[0].opts.replayPath, undefined);
    assert.equal(submits[0].opts.replayInputs, undefined);
    assert.deepEqual(saved, [{ id: 'watch-1', digest: digestOf('header\nprice: 20') }]);
    assert.deepEqual(sent, []);
  });
});

test('a missing price notifies without running, and recovery to a qualifying price runs the goal', async () => {
  const saved = [];
  const submitted = [];
  let text = 'other item: 5';
  const schedule = { mode: 'run', condition: { kind: 'lte', value: 10 } };
  await withRuntime(async (sent) => {
    const runner = watchRunner({
      saved,
      readWatchedText: async () => watchPage(text),
      submit: async (goal, opts) => {
        submitted.push(goal);
        await opts.onExecutionStarted();
      },
    });
    await new Promise((resolve) => runner.run(watchShortcut(schedule, { lastDigest: digestOf() }), resolve, 19));
    await flush();
    assert.deepEqual(submitted, []);
    assert.deepEqual(saved, [{ id: 'watch-1', digest: digestOf(text) }]);
    assert.deepEqual(sent.map(({ outcome, watchReason, tabId, watchCheck }) => [outcome, watchReason, tabId, watchCheck]), [['error', 'number_lte', 19, true]]);

    text = 'header\nprice: 10';
    await runAccepted(runner, watchShortcut(schedule, { lastDigest: saved[0].digest }));
    await flush();
    assert.deepEqual(submitted, ['가격을 정리해 줘\n\n감시 대상 페이지 주소: https://example.com/news']);
    assert.deepEqual(saved[1], { id: 'watch-1', digest: digestOf(text) });
    assert.equal(sent.length, 1);
  });
});

for (const outcome of ['error', 'stopped']) {
  test(`run mode preserves a ${outcome} task outcome`, async () => {
    const finished = [];
    await withRuntime(async () => {
      const runner = watchRunner({
        digestText: 'header\nprice: 20',
        onFinished: (_shortcut, finishedOutcome) => finished.push(finishedOutcome),
        submit: async (_text, opts) => {
          await opts.onExecutionStarted();
          opts.onFinished({ outcome });
          return { outcome: 'done' };
        },
      });
      await runAccepted(runner, watchShortcut({ mode: 'run' }, { lastDigest: digestOf() }));
      await flush();
      assert.deepEqual(finished, [outcome]);
    });
  });
}

test('a refused watch run keeps the old digest so the next interval checks again', async () => {
  const saved = [];
  await withRuntime(async (sent) => {
    const runner = watchRunner({
      saved,
      digestText: 'header\nprice: 20',
      submit: () => false,
    });
    await runAccepted(runner, watchShortcut({ mode: 'run' }, { lastDigest: digestOf() }));
    await flush();
    assert.deepEqual(saved, [
      { id: 'watch-1', digest: digestOf('header\nprice: 20') },
      { id: 'watch-1', digest: digestOf() },
    ]);
    assert.equal(sent[0].watchReason, 'refused');
    assert.equal(sent[0].outcome, 'error');
  });
});

test('a run that throws before starting restores the old digest and sends an error notice', async () => {
  const saved = [];
  await withRuntime(async (sent) => {
    const runner = watchRunner({
      saved,
      digestText: 'header\nprice: 20',
      submit: async () => {
        throw new Error('vault unavailable');
      },
    });
    await runAccepted(runner, watchShortcut({ mode: 'run' }, { lastDigest: digestOf() }));
    await flush();
    assert.deepEqual(saved, [
      { id: 'watch-1', digest: digestOf('header\nprice: 20') },
      { id: 'watch-1', digest: digestOf() },
    ]);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].outcome, 'error');
  });
});

test('a run that throws after starting keeps the new digest', async () => {
  const saved = [];
  await withRuntime(async (sent) => {
    const runner = watchRunner({
      saved,
      digestText: 'header\nprice: 20',
      submit: async (_text, opts) => {
        await opts.onExecutionStarted();
        throw new Error('stream failed');
      },
    });
    await runAccepted(runner, watchShortcut({ mode: 'run' }, { lastDigest: digestOf() }));
    await flush();
    assert.deepEqual(saved, [{ id: 'watch-1', digest: digestOf('header\nprice: 20') }]);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].outcome, 'error');
  });
});

test('a watch run cancelled after its start marker restores the previous digest', async () => {
  const saved = [];
  await withRuntime(async (sent) => {
    const runner = watchRunner({
      saved,
      digestText: 'header\nprice: 20',
      submit: async (_text, opts) => {
        await opts.onExecutionStarted();
        return false;
      },
    });
    await runAccepted(runner, watchShortcut({ mode: 'run' }, { lastDigest: digestOf() }));
    await flush();
    assert.deepEqual(saved, [
      { id: 'watch-1', digest: digestOf('header\nprice: 20') },
      { id: 'watch-1', digest: digestOf() },
    ]);
    assert.equal(sent[0].outcome, 'error');
    assert.equal(sent[0].watchReason, 'refused');
  });
});

test('a failed digest save in run mode submits nothing and sends an error notice', async () => {
  let submitted = false;
  await withRuntime(async (sent) => {
    const runner = watchRunner({
      digestText: 'header\nprice: 20',
      submit: () => {
        submitted = true;
      },
      saveWatchDigest: async () => {
        throw new Error('quota exceeded');
      },
    });
    await runAccepted(runner, watchShortcut({ mode: 'run' }, { lastDigest: digestOf() }));
    await flush();
    assert.equal(submitted, false);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].outcome, 'error');
  });
});

test('a watch page redirected to another host sends an error notice without saving', async () => {
  const saved = [];
  await withRuntime(async (sent) => {
    const runner = watchRunner({
      saved,
      digestText: 'header\nprice: 20',
      tabs: fakeTabs('https://elsewhere.example.org/'),
    });
    await runAccepted(runner, watchShortcut({}, { lastDigest: digestOf() }));
    await flush();
    assert.deepEqual(saved, []);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].outcome, 'error');
    assert.equal(sent[0].watchReason, 'redirect');
  });
});

for (const mode of ['notify', 'run']) {
  for (const redirectedUrl of ['https://elsewhere.example.org/', 'http://example.com/news']) {
    test(`navigation to ${redirectedUrl} after load only sends a redirect error in ${mode} mode`, async () => {
      const saved = [];
      const submitted = [];
      const tabs = fakeTabs('https://example.com/news');
      await withRuntime(async (sent) => {
        const runner = watchRunner({
          tabs,
          saved,
          submit: (goal) => submitted.push(goal),
          readWatchedText: async (_tabId, selector) => runInNewContext(watchTextExpression(selector), {
            location: { href: redirectedUrl },
            document: { body: { innerText: 'price: 20' } },
          }),
        });
        await runAccepted(runner, watchShortcut({ mode }, { lastDigest: digestOf() }));
        await flush();
        assert.deepEqual(saved, []);
        assert.deepEqual(submitted, []);
        assert.deepEqual(sent.map(({ outcome, watchReason }) => [outcome, watchReason]), [['error', 'redirect']]);
        assert.deepEqual(tabs.removed, [7]);
      });
    });
  }
}

test('a check whose watch target was edited mid-read is discarded without notifying or submitting', async () => {
  const shortcut = watchShortcut({ mode: 'run' }, { lastDigest: digestOf() });
  const saved = [];
  const submitted = [];
  const finished = [];
  let stored = shortcut;
  await withRuntime(async (sent) => {
    const runner = watchRunner({
      saved,
      readWatchedText: async () => {
        stored = { ...shortcut, schedule: { ...shortcut.schedule, url: 'https://example.com/other' } };
        return watchPage('header\nprice: 20');
      },
      reloadStoredShortcut: async () => stored,
      submit: (goal) => submitted.push(goal),
      onFinished: (_shortcut, outcome) => finished.push(outcome),
    });
    await runAccepted(runner, shortcut);
    await flush();
    assert.deepEqual(sent, []);
    assert.deepEqual(saved, []);
    assert.deepEqual(submitted, []);
    assert.deepEqual(finished, ['stopped']);
  });
});

test('a failed watch read sends an error notice', async () => {
  await withRuntime(async (sent) => {
    const runner = watchRunner({
      readWatchedText: async () => {
        throw new Error('boom');
      },
    });
    await runAccepted(runner, watchShortcut({}, { lastDigest: digestOf() }));
    await flush();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].outcome, 'error');
  });
});

test('a slow read that disables or deletes the watch does not notify, save, or finish as done', async () => {
  for (const change of ['disabled', 'deleted']) {
    const saved = [];
    const finished = [];
    const tabs = fakeTabs('https://example.com/news');
    const shortcut = watchShortcut({}, { lastDigest: digestOf() });
    let stored = shortcut;
    await withRuntime(async (sent) => {
      const runner = watchRunner({
        saved,
        tabs,
        readWatchedText: async () => {
          stored = change === 'deleted' ? null : { ...stored, schedule: { ...stored.schedule, enabled: false } };
          return watchPage('header\nprice: 20');
        },
        reloadStoredShortcut: async () => stored,
        onFinished: (_shortcut, finishedOutcome) => finished.push(finishedOutcome),
      });
      assert.equal(await runner.checkNotifyWatch(shortcut), false);
      assert.deepEqual(saved, []);
      assert.deepEqual(sent, []);
      assert.deepEqual(tabs.removed, [7]);
      assert.deepEqual(finished, ['stopped']);
    });
  }
});

test('an unchanged watch still notifies, saves, and finishes after the read', async () => {
  const saved = [];
  const finished = [];
  const stored = watchShortcut({}, { lastDigest: digestOf() });
  await withRuntime(async (sent) => {
    const runner = watchRunner({
      saved,
      digestText: 'header\nprice: 20',
      reloadStoredShortcut: async () => stored,
      onFinished: (_shortcut, finishedOutcome) => finished.push(finishedOutcome),
    });
    await runAccepted(runner, stored);
    await flush();
    assert.deepEqual(saved, [{ id: 'watch-1', digest: digestOf('header\nprice: 20') }]);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].outcome, 'changed');
    assert.deepEqual(finished, ['done']);
  });
});

test('a read error after the watch is disabled does not notify or finish as done', async () => {
  const saved = [];
  const finished = [];
  const tabs = fakeTabs('https://example.com/news');
  let stored = watchShortcut({}, { lastDigest: digestOf() });
  await withRuntime(async (sent) => {
    const runner = watchRunner({
      saved,
      tabs,
      readWatchedText: async () => {
        stored = { ...stored, schedule: { ...stored.schedule, enabled: false } };
        throw new Error('boom');
      },
      reloadStoredShortcut: async () => stored,
      onFinished: (_shortcut, finishedOutcome) => finished.push(finishedOutcome),
    });
    await runAccepted(runner, watchShortcut({}, { lastDigest: digestOf() }));
    await flush();
    assert.deepEqual(saved, []);
    assert.deepEqual(sent, []);
    assert.deepEqual(tabs.removed, [7]);
    assert.deepEqual(finished, ['stopped']);
  });
});

test('a watch occurrence stopped at start is discarded without an error notice', async () => {
  const saved = [];
  const finished = [];
  let read = false;
  let submitted = false;
  await withRuntime(async (sent) => {
    const runner = watchRunner({
      saved,
      submit: () => { submitted = true; },
      readWatchedText: async () => { read = true; return watchPage('header\nprice: 20'); },
      onFinished: (_shortcut, finishedOutcome) => finished.push(finishedOutcome),
      onStarted: () => null,
    });
    const accepted = await runAccepted(runner, watchShortcut({}, { lastDigest: digestOf() }));
    await flush();
    assert.deepEqual(accepted, { accepted: true });
    assert.deepEqual(finished, ['stopped']);
    assert.deepEqual(sent, []);
    assert.deepEqual(saved, []);
    assert.equal(read, false);
    assert.equal(submitted, false);
  });
});

test('settings export keeps the watch configuration but leaves out its generation, digest and run marker', () => {
  const shortcut = watchShortcut({ watchGeneration: 'watch-generation' }, {
    lastDigest: digestOf(),
    watchRun: { occurrenceTimestamp: 1, digest: digestOf(), started: true },
  });
  const exported = buildSettingsExport({}, [shortcut]).shortcuts[0];
  assert.deepEqual(exported.schedule, watchShortcut().schedule);
  assert.equal('lastDigest' in exported, false);
  assert.equal('watchRun' in exported, false);
});

test('a slow read across disable and re-enable with the same options discards the stale check', async () => {
  const shortcut = watchShortcut({ watchGeneration: 1 }, { lastDigest: digestOf() });
  let stored = shortcut;
  const saved = [];
  const finished = [];
  const tabs = fakeTabs('https://example.com/news');
  await withRuntime(async (sent) => {
    const runner = watchRunner({
      saved,
      tabs,
      readWatchedText: async () => {
        stored = watchShortcut({ watchGeneration: 3 }, { lastDigest: undefined });
        return watchPage('header\nprice: 20');
      },
      reloadStoredShortcut: async () => stored,
      onFinished: (_shortcut, outcome) => finished.push(outcome),
    });
    assert.equal(await runner.checkNotifyWatch(shortcut), false);
    assert.deepEqual(saved, []);
    assert.deepEqual(sent, []);
    assert.deepEqual(tabs.removed, [7]);
    assert.deepEqual(finished, ['stopped']);
  });
});

test('a notify watch check stops when saving its digest is rejected due to a newer activation', async () => {
  const shortcut = watchShortcut({ watchGeneration: 1 }, { lastDigest: undefined });
  const finished = [];
  const runner = watchRunner({
    saveWatchDigest: async () => false,
    reloadStoredShortcut: async () => shortcut,
    onFinished: (_shortcut, outcome) => finished.push(outcome),
  });
  assert.equal(await runner.checkNotifyWatch(shortcut), false);
  assert.deepEqual(finished, ['stopped']);
});

test('an undetermined condition watch stops when saving its digest is rejected', async () => {
  const shortcut = watchShortcut({
    watchGeneration: 'gen-1',
    phrase: 'price',
    condition: { kind: 'lte', value: 100 },
  }, { lastDigest: digestOf('price: 200') });
  const finished = [];
  const notifications = [];
  const runner = watchRunner({
    readWatchedText: async () => watchPage('price: unavailable'),
    saveWatchDigest: async () => false,
    reloadStoredShortcut: async () => shortcut,
    notifyWatchResult: async (payload) => {
      notifications.push(payload);
      return true;
    },
    onFinished: (_shortcut, outcome) => finished.push(outcome),
  });
  assert.equal(await runner.checkNotifyWatch(shortcut), false);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].outcome, 'error');
  assert.deepEqual(finished, ['stopped']);
});

for (const [throws, completed] of [[false, false], [false, true], [true, false], [true, true]]) {
  test(`watch start recording ${throws ? 'exception' : 'refusal'} suppresses the normal result notification when submit returns ${completed}`, async () => {
    await withRuntime(async (sent) => {
      const runner = watchRunner({
        digestText: 'price: 20',
        markWatchRunExecutionStarted: async () => {
          if (throws) throw new Error('storage unavailable');
          return false;
        },
        submit: async (_text, opts) => {
          await assert.rejects(opts.onExecutionStarted(), /watch_run_not_recorded/);
          assert.equal(opts.shouldNotifyScheduledResult(), false);
          return completed;
        },
      });
      await runAccepted(runner, watchShortcut({ mode: 'run' }, { lastDigest: digestOf() }));
      await flush();
      assert.equal(sent.length, 1);
      assert.equal(sent[0].watchReason, 'not_recorded');
    });
  });
}