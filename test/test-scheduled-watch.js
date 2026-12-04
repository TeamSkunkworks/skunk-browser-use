import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import { createScheduledRunner } from '../extension/scheduled-runner.js';
import { readWatchedDigest, watchDigest, watchTextExpression } from '../extension/scheduled-watch.js';
import { buildSettingsExport } from '../extension/settings-transfer.js';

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

function watchRunner({ saved = [], submit = () => {}, digestText = 'header\nprice: 10', tabs = fakeTabs('https://example.com/news'), readWatchedText = async () => watchPage(digestText), saveWatchDigest = async (id, digest) => { saved.push({ id, digest }); return true; }, notifyWatchResult } = {}) {
  return createScheduledRunner({
    locks: null,
    submit,
    tabs,
    readWatchedText,
    saveWatchDigest,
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
  const digest = await readWatchedDigest({
    url: 'https://example.com/news',
    phrase: 'price',
    tabs,
    readText: async () => watchPage('header\nprice: 10', 'https://example.com/latest'),
  });
  assert.equal(digest, digestOf());
  assert.deepEqual(tabs.removed, [7]);
});

test('watch waits for navigation when the initial blank tab reports complete', async () => {
  const tabs = fakeTabs('https://example.com/news');
  let calls = 0;
  tabs.get = async () => ({ id: 7, status: 'complete', url: ++calls === 1 ? 'about:blank' : 'https://example.com/news' });
  const digest = await readWatchedDigest({ url: 'https://example.com/news', phrase: 'price', tabs, readText: async () => watchPage('price: 10'), pollMs: 0 });
  assert.equal(digest, digestOf('price: 10'));
  assert.equal(calls, 2);
  assert.deepEqual(tabs.removed, [7]);
});

test('watch read rejects a non-text result instead of digesting it', async () => {
  const tabs = fakeTabs('https://example.com/news');
  await assert.rejects(
    readWatchedDigest({ url: 'https://example.com/news', tabs, readText: async () => ({ ok: false }) }),
    /본문을 읽지/,
  );
});

test('watch read rejects a malformed snapshot URL and closes its tab', async () => {
  const tabs = fakeTabs('https://example.com/news');
  await assert.rejects(
    readWatchedDigest({ url: 'https://example.com/news', tabs, readText: async () => watchPage('price: 10', 'not a URL') }),
    { watchReason: 'unreadable' },
  );
  assert.deepEqual(tabs.removed, [7]);
});

test('watch read rejects a page redirected to another host and still closes its tab', async () => {
  const tabs = fakeTabs('https://elsewhere.example.org/');
  let read = false;
  await assert.rejects(
    readWatchedDigest({
      url: 'https://example.com/news',
      tabs,
      readText: async () => {
        read = true;
        return watchPage('x');
      },
    }),
    /다른 호스트/,
  );
  assert.equal(read, false);
  assert.deepEqual(tabs.removed, [7]);
});

test('watch read rejects a port change after load and closes its tab', async () => {
  const url = 'https://example.com:8443/news';
  const tabs = fakeTabs(url);
  await assert.rejects(
    readWatchedDigest({ url, tabs, readText: async () => watchPage('price: 20', 'https://example.com:9443/news') }),
    { watchReason: 'redirect' },
  );
  assert.deepEqual(tabs.removed, [7]);
});

test('watch read fails when the page never finishes loading and closes its tab', async () => {
  const tabs = fakeTabs('https://example.com/news', 'loading');
  await assert.rejects(
    readWatchedDigest({ url: 'https://example.com/news', tabs, readText: async () => watchPage(''), timeoutMs: 0 }),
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
    version: 1,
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
      submit: (text, opts) => {
        submits.push({ text, opts });
        opts.onStarted();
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
      submit: (goal, opts) => {
        submitted.push(goal);
        opts.onStarted();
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
      submit: (_text, opts) => {
        opts.onStarted();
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
  test(`a cross-host navigation after load only sends a redirect error in ${mode} mode`, async () => {
    const saved = [];
    const submitted = [];
    const tabs = fakeTabs('https://example.com/news');
    await withRuntime(async (sent) => {
      const runner = watchRunner({
        tabs,
        saved,
        submit: (goal) => submitted.push(goal),
        readWatchedText: async (_tabId, selector) => runInNewContext(watchTextExpression(selector), {
          location: { href: 'https://elsewhere.example.org/' },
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

test('a check whose watch target was edited mid-read is discarded without notifying or submitting', async () => {
  let submitted = false;
  await withRuntime(async (sent) => {
    const runner = watchRunner({
      digestText: 'header\nprice: 20',
      submit: () => {
        submitted = true;
      },
      saveWatchDigest: async () => false,
    });
    await runAccepted(runner, watchShortcut({ mode: 'run' }, { lastDigest: digestOf() }));
    await flush();
    assert.equal(submitted, false);
    assert.deepEqual(sent, []);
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

test('settings export leaves out the watch digest', () => {
  const exported = buildSettingsExport({}, [watchShortcut({}, { lastDigest: digestOf() })]);
  assert.equal(exported.shortcuts.length, 1);
  assert.equal('lastDigest' in exported.shortcuts[0], false);
});
