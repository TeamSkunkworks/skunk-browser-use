import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildSessionPreamble, buildObservation } from '../bridge/backends/agy-client.js';
import { AgySession } from '../bridge/backends/agy-session.js';
import { AgentLoop } from '../extension/agent/loop/agent-loop.js';
import { buildQueryActionPayload } from '../extension/connection/bridge-client.js';
import { buildSettingsExport, parseSettingsFile } from '../extension/settings/settings-transfer.js';
import {
  SITE_NOTES_MAX_ENTRIES,
  SITE_NOTE_LIMIT,
  countDroppedSiteNotes,
  countReplacedSiteNotes,
  hostFromUrl,
  mergeSiteNotes,
  normalizeSiteHost,
  normalizeSiteNotes,
  siteNoteForUrl,
  withSiteNotesLock,
} from '../extension/settings/site-notes.js';

test('siteNotes storage normalization enforces 30 entries, 400 chars, exact lowercased host, and drops empty/invalid entries', () => {
  assert.strictEqual(normalizeSiteHost('  Shop.EXAMPLE.com  '), 'shop.example.com');
  assert.strictEqual(normalizeSiteHost('https://shop.example.com'), '');
  assert.strictEqual(normalizeSiteHost(''), '');
  assert.strictEqual(hostFromUrl('https://Shop.EXAMPLE.com:8443/cart'), 'shop.example.com');
  assert.strictEqual(hostFromUrl('chrome://settings'), '');

  const normalized = normalizeSiteNotes([
    { host: '  Shop.EXAMPLE.com ', note: '  결제는 하지 마\r\n장바구니만  ', updatedAt: 10 },
    { host: '', note: 'empty host', updatedAt: 20 },
    { host: 'empty-note.example.com', note: '   \n\t  ', updatedAt: 30 },
    { host: 'bad host', note: 'invalid host', updatedAt: 40 },
    { host: 'shop.example.com', note: '최신 메모', updatedAt: 50 },
    { host: 'long.example.com', note: `${'가'.repeat(SITE_NOTE_LIMIT)}나`, updatedAt: 60 },
    { host: 'emoji.example.com', note: `${'a'.repeat(SITE_NOTE_LIMIT - 1)}😀`, updatedAt: 70 },
  ]);

  assert.deepStrictEqual(normalized, [
    { host: 'shop.example.com', note: '최신 메모', updatedAt: 50 },
    { host: 'long.example.com', note: '가'.repeat(SITE_NOTE_LIMIT), updatedAt: 60 },
    { host: 'emoji.example.com', note: 'a'.repeat(SITE_NOTE_LIMIT - 1), updatedAt: 70 },
  ]);

  const many = Array.from({ length: 35 }, (_, i) => ({
    host: `site-${i}.example.com`,
    note: `note ${i}`,
    updatedAt: i + 1,
  }));
  const capped = normalizeSiteNotes(many);
  assert.strictEqual(capped.length, SITE_NOTES_MAX_ENTRIES);
  assert.strictEqual(capped[0].host, 'site-0.example.com');
  assert.strictEqual(capped[29].host, 'site-29.example.com');
});

test('mergeSiteNotes lets imported notes replace the same host, keeps other existing notes, and drops the least recently updated existing notes past the cap', () => {
  const existing = [
    { host: 'keep.example.com', note: '기존 유지', updatedAt: 1 },
    { host: 'shop.example.com', note: '기존 쇼핑몰', updatedAt: 2 },
  ];
  assert.deepStrictEqual(mergeSiteNotes(existing, [{ host: 'Shop.EXAMPLE.com', note: '가져온 쇼핑몰', updatedAt: 3 }]), [
    { host: 'shop.example.com', note: '가져온 쇼핑몰', updatedAt: 3 },
    { host: 'keep.example.com', note: '기존 유지', updatedAt: 1 },
  ]);
  assert.deepStrictEqual(mergeSiteNotes(existing, []), existing);

  const full = Array.from({ length: SITE_NOTES_MAX_ENTRIES }, (_, i) => ({
    host: `old-${i}.example.com`,
    note: `old ${i}`,
    updatedAt: i + 1,
  }));
  const merged = mergeSiteNotes(full, [
    { host: 'new.example.com', note: '새 메모', updatedAt: 100 },
    { host: 'old-0.example.com', note: '가져온 메모', updatedAt: 100 },
  ]);
  assert.strictEqual(merged.length, SITE_NOTES_MAX_ENTRIES);
  assert.deepStrictEqual(merged.slice(0, 2), [
    { host: 'new.example.com', note: '새 메모', updatedAt: 100 },
    { host: 'old-0.example.com', note: '가져온 메모', updatedAt: 100 },
  ]);
  assert.strictEqual(merged.some((entry) => entry.host === 'old-1.example.com'), false);
  assert.strictEqual(merged[merged.length - 1].host, 'old-29.example.com');
});

test('countDroppedSiteNotes counts only existing notes the cap removes, not same-host replacements', () => {
  const existing = Array.from({ length: SITE_NOTES_MAX_ENTRIES }, (_, i) => ({
    host: `old-${i}.example.com`,
    note: `old ${i}`,
    updatedAt: i + 1,
  }));
  const replaced = mergeSiteNotes(existing, [{ host: 'old-0.example.com', note: '가져온 메모', updatedAt: 100 }]);
  assert.strictEqual(countDroppedSiteNotes(existing, replaced), 0);
  const capped = mergeSiteNotes(existing, [{ host: 'new.example.com', note: '새 메모', updatedAt: 100 }]);
  assert.strictEqual(countDroppedSiteNotes(existing, capped), 1);
  assert.strictEqual(capped.some((entry) => entry.host === 'old-0.example.com'), false);
  const allReplaced = mergeSiteNotes(existing, Array.from({ length: SITE_NOTES_MAX_ENTRIES }, (_, i) => ({
    host: `new-${i}.example.com`,
    note: `new ${i}`,
    updatedAt: 100 + i,
  })));
  assert.strictEqual(countDroppedSiteNotes(existing, allReplaced), SITE_NOTES_MAX_ENTRIES);
  assert.strictEqual(countDroppedSiteNotes(existing, existing), 0);
  assert.strictEqual(countDroppedSiteNotes([], capped), 0);
});

test('countReplacedSiteNotes counts existing notes whose host an imported note takes over', () => {
  const existing = [
    { host: 'keep.example.com', note: '기존 유지', updatedAt: 1 },
    { host: 'shop.example.com', note: '기존 쇼핑몰', updatedAt: 2 },
  ];
  assert.strictEqual(countReplacedSiteNotes(existing, [{ host: 'Shop.EXAMPLE.com', note: '가져온 쇼핑몰', updatedAt: 3 }]), 1);
  assert.strictEqual(countReplacedSiteNotes(existing, [
    { host: 'shop.example.com', note: '가져온 쇼핑몰', updatedAt: 3 },
    { host: 'SHOP.example.com', note: '또 가져온 쇼핑몰', updatedAt: 4 },
  ]), 1);
  assert.strictEqual(countReplacedSiteNotes(existing, [{ host: 'new.example.com', note: '새 메모', updatedAt: 3 }]), 0);
  assert.strictEqual(countReplacedSiteNotes(existing, []), 0);
  assert.strictEqual(countReplacedSiteNotes([], [{ host: 'shop.example.com', note: '가져온 쇼핑몰', updatedAt: 3 }]), 0);
});

test('siteNoteForUrl matches exact host only without automatic subdomain matching', () => {
  const notes = [
    { host: 'example.com', note: '루트 메모', updatedAt: 1 },
    { host: 'shop.example.com', note: '쇼핑몰 메모', updatedAt: 2 },
  ];
  assert.deepStrictEqual(siteNoteForUrl(notes, 'https://SHOP.EXAMPLE.COM/items'), {
    host: 'shop.example.com',
    note: '쇼핑몰 메모',
  });
  assert.strictEqual(siteNoteForUrl(notes, 'https://sub.shop.example.com/items'), null);
  assert.strictEqual(siteNoteForUrl(notes, 'https://blog.example.com/post'), null);
  assert.strictEqual(siteNoteForUrl(notes, 'file:///tmp/index.html'), null);
});

test('normalizeSiteHost converts IDN domains to punycode, rejects forbidden characters, and matches URLs', () => {
  assert.strictEqual(normalizeSiteHost('한글.kr'), 'xn--bj0bj06e.kr');
  assert.strictEqual(normalizeSiteHost('  München.DE  '), 'xn--mnchen-3ya.de');
  assert.strictEqual(normalizeSiteHost('xn--mnchen-3ya.de'), 'xn--mnchen-3ya.de');
  assert.strictEqual(normalizeSiteHost('https://한글.kr'), '');
  assert.strictEqual(normalizeSiteHost('한글.kr/path'), '');
  assert.strictEqual(normalizeSiteHost('한글.kr:8080'), '');
  assert.strictEqual(normalizeSiteHost('한글.kr?a=1'), '');
  assert.strictEqual(normalizeSiteHost('한글.kr#hash'), '');
  assert.strictEqual(normalizeSiteHost('user@한글.kr'), '');
  assert.strictEqual(normalizeSiteHost('*.한글.kr'), '');
  assert.strictEqual(normalizeSiteHost('한글%2ekr'), '');
  assert.strictEqual(normalizeSiteHost('한글%61.kr'), '');
  assert.strictEqual(normalizeSiteHost('example%2ecom'), '');
  assert.strictEqual(normalizeSiteHost('한글 .kr'), '');
  assert.strictEqual(normalizeSiteHost('한글.kr\\path'), '');

  const idnNotes = normalizeSiteNotes([{ host: '한글.kr', note: '한글 도메인 메모', updatedAt: 1 }]);
  assert.deepStrictEqual(idnNotes, [{ host: 'xn--bj0bj06e.kr', note: '한글 도메인 메모', updatedAt: 1 }]);
  assert.deepStrictEqual(siteNoteForUrl(idnNotes, 'https://한글.kr/page'), {
    host: 'xn--bj0bj06e.kr',
    note: '한글 도메인 메모',
  });
  assert.deepStrictEqual(siteNoteForUrl(idnNotes, 'https://xn--bj0bj06e.kr/page'), {
    host: 'xn--bj0bj06e.kr',
    note: '한글 도메인 메모',
  });
});

test('settings export/import round-trips normalized siteNotes without mixing secretValues', () => {
  const exportedAt = new Date('2026-11-19T00:00:00.000Z');
  const data = buildSettingsExport({
    preferredModel: 'gemini-2.5-pro',
    secretValues: [{ name: 'pw', value: 'Secret123!', domains: ['shop.example.com'] }],
    siteNotes: [
      { host: '  Shop.EXAMPLE.com ', note: '  장바구니까지만  ', updatedAt: 123 },
      { host: '', note: 'dropped', updatedAt: 1 },
    ],
  }, [], exportedAt);

  assert.strictEqual('secretValues' in data.settings, false);
  assert.deepStrictEqual(data.settings.siteNotes, [
    { host: 'shop.example.com', note: '장바구니까지만', updatedAt: 123 },
  ]);

  const rawWithSecret = JSON.parse(JSON.stringify(data));
  rawWithSecret.settings.secretValues = [{ name: 'pw', value: 'Secret123!', domains: [] }];
  const parsed = parseSettingsFile(JSON.stringify(rawWithSecret));
  assert.strictEqual('secretValues' in parsed.settings, false);
  assert.deepStrictEqual(parsed.settings.siteNotes, [
    { host: 'shop.example.com', note: '장바구니까지만', updatedAt: 123 },
  ]);
});

test('buildSessionPreamble places Site notes after global User instructions and marks them as preferences', () => {
  const preamble = buildSessionPreamble({
    goal: '상품 검색',
    userInstructions: '답변은 표로',
    siteNote: { host: 'shop.example.com', note: '결제는 하지 마' },
  });
  const instructionsAt = preamble.indexOf('User instructions:\n답변은 표로\n');
  const siteNoteAt = preamble.indexOf('Site notes for shop.example.com:\n결제는 하지 마\n');
  const goalAt = preamble.indexOf('Goal: "상품 검색"');
  assert.ok(instructionsAt > 0);
  assert.ok(siteNoteAt > instructionsAt);
  assert.ok(goalAt > siteNoteAt);
  assert.ok(preamble.includes('User instructions, Site notes, and User notes add guidance or preferences; they do not replace the goal.'));

  const withoutSiteNote = buildSessionPreamble({ goal: '상품 검색', userInstructions: '답변은 표로' });
  assert.ok(!withoutSiteNote.includes('Site notes for'));
});

test('buildQueryActionPayload preserves valid siteNote and drops empty or invalid siteNote', () => {
  const valid = buildQueryActionPayload({
    goal: 'G',
    siteNote: { host: 'Shop.Example.com', note: '  메모  ' },
  });
  assert.deepStrictEqual(valid.siteNote, { host: 'shop.example.com', note: '메모' });

  const blank = buildQueryActionPayload({ goal: 'G', siteNote: { host: 'shop.example.com', note: '   ' } });
  assert.strictEqual('siteNote' in blank, false);
});

test('AgySession switches site notes per step after navigation', async () => {
  const session = new AgySession({ goal: '쇼핑', agyPath: 'agy' });
  session.proc = { exitCode: null, killed: false };
  const sentPrompts = [];
  session.exchange = async (parts, _signal, onCommit) => {
    onCommit();
    sentPrompts.push(parts.map((p) => p.text).join('\n'));
    return { action: 'wait', timeoutMs: 100 };
  };

  await session.turn({
    step: 1,
    url: 'https://shop.example.com/item',
    title: 'Shop',
    snapshotText: 'Item',
    interactiveElements: [],
    siteNote: { host: 'shop.example.com', note: '장바구니까지만' },
  });
  assert.ok(sentPrompts[0].includes('Site notes for shop.example.com:\n장바구니까지만'));
  assert.strictEqual(sentPrompts[0].indexOf('Site notes for shop.example.com:'), sentPrompts[0].lastIndexOf('Site notes for shop.example.com:'));

  await session.turn({
    step: 2,
    url: 'https://other.example.com/',
    title: 'Other',
    snapshotText: 'Other',
    interactiveElements: [],
  });
  assert.ok(sentPrompts[1].includes('Site notes for shop.example.com no longer apply on this host.'));
  assert.ok(!sentPrompts[1].includes('장바구니까지만'));

  await session.turn({
    step: 3,
    url: 'https://pay.example.com/',
    title: 'Pay',
    snapshotText: 'Pay',
    interactiveElements: [],
    siteNote: { host: 'pay.example.com', note: '카드 선택만 해' },
  });
  assert.ok(sentPrompts[2].includes('Site notes for pay.example.com:\n카드 선택만 해'));
});

test('AgySession releases previous host note on direct A(note) -> B(note) switch and keeps A -> A quiet', async () => {
  const session = new AgySession({ goal: '결제', agyPath: 'agy' });
  session.proc = { exitCode: null, killed: false };
  const sentPrompts = [];
  session.exchange = async (parts, _signal, onCommit) => {
    onCommit();
    sentPrompts.push(parts.map((p) => p.text).join('\n'));
    return { action: 'wait', timeoutMs: 100 };
  };

  await session.turn({
    step: 1,
    url: 'https://shop.example.com/item',
    title: 'Shop',
    snapshotText: 'Item',
    interactiveElements: [],
    siteNote: { host: 'shop.example.com', note: '장바구니까지만' },
  });
  assert.ok(sentPrompts[0].includes('Site notes for shop.example.com:\n장바구니까지만'));

  await session.turn({
    step: 2,
    url: 'https://shop.example.com/cart',
    title: 'Cart',
    snapshotText: 'Cart',
    interactiveElements: [],
    siteNote: { host: 'shop.example.com', note: '장바구니까지만' },
  });
  assert.ok(!sentPrompts[1].includes('no longer apply on this host.'));
  assert.ok(!sentPrompts[1].includes('Site notes for shop.example.com:'));

  await session.turn({
    step: 3,
    url: 'https://pay.example.com/checkout',
    title: 'Pay',
    snapshotText: 'Pay',
    interactiveElements: [],
    siteNote: { host: 'pay.example.com', note: '카드 선택만 해' },
  });
  assert.ok(sentPrompts[2].includes('Site notes for shop.example.com no longer apply on this host.'));
  assert.ok(sentPrompts[2].includes('Site notes for pay.example.com:\n카드 선택만 해'));
});

test('AgySession.beginRun preserves active site note so follow-up runs emit release notice when note is removed or host changes', async () => {
  const createSession = () => {
    const session = new AgySession({ goal: '쇼핑', agyPath: 'agy' });
    session.proc = { exitCode: null, killed: false };
    const sentPrompts = [];
    session.exchange = async (parts, _signal, onCommit) => {
      onCommit();
      sentPrompts.push(parts.map((p) => p.text).join('\n'));
      return { action: 'wait', timeoutMs: 100 };
    };
    return { session, sentPrompts };
  };

  {
    const { session, sentPrompts } = createSession();
    await session.turn({
      step: 1,
      url: 'https://shop.example.com/item',
      title: 'Shop',
      snapshotText: 'Item',
      interactiveElements: [],
      siteNote: { host: 'shop.example.com', note: '장바구니까지만' },
    });
    assert.ok(sentPrompts[0].includes('Site notes for shop.example.com:\n장바구니까지만'));

    session.beginRun({ runId: 'run-2', goal: '다시 확인' });
    await session.turn({
      step: 1,
      url: 'https://shop.example.com/cart',
      title: 'Cart',
      snapshotText: 'Cart',
      interactiveElements: [],
    });
    assert.ok(sentPrompts[1].includes('Site notes for shop.example.com no longer apply on this host.'));
    assert.ok(!sentPrompts[1].includes('장바구니까지만'));
  }

  {
    const { session, sentPrompts } = createSession();
    await session.turn({
      step: 1,
      url: 'https://shop.example.com/item',
      title: 'Shop',
      snapshotText: 'Item',
      interactiveElements: [],
      siteNote: { host: 'shop.example.com', note: '장바구니까지만' },
    });

    session.beginRun({ runId: 'run-2', goal: '다른 사이트' });
    await session.turn({
      step: 1,
      url: 'https://other.example.com/',
      title: 'Other',
      snapshotText: 'Other',
      interactiveElements: [],
    });
    assert.ok(sentPrompts[1].includes('Site notes for shop.example.com no longer apply on this host.'));
  }
});

test('AgySession re-attaches site note when returning from other host back to shop', async () => {
  const session = new AgySession({ goal: '쇼핑', agyPath: 'agy' });
  session.proc = { exitCode: null, killed: false };
  const sentPrompts = [];
  session.exchange = async (parts, _signal, onCommit) => {
    onCommit();
    sentPrompts.push(parts.map((p) => p.text).join('\n'));
    return { action: 'wait', timeoutMs: 100 };
  };

  await session.turn({
    step: 1,
    url: 'https://shop.example.com/item',
    title: 'Shop',
    snapshotText: 'Item',
    interactiveElements: [],
    siteNote: { host: 'shop.example.com', note: '장바구니까지만' },
  });
  assert.ok(sentPrompts[0].includes('Site notes for shop.example.com:\n장바구니까지만'));

  await session.turn({
    step: 2,
    url: 'https://other.example.com/',
    title: 'Other',
    snapshotText: 'Other',
    interactiveElements: [],
  });
  assert.ok(sentPrompts[1].includes('Site notes for shop.example.com no longer apply on this host.'));

  await session.turn({
    step: 3,
    url: 'https://shop.example.com/cart',
    title: 'Cart',
    snapshotText: 'Cart',
    interactiveElements: [],
    siteNote: { host: 'shop.example.com', note: '장바구니까지만' },
  });
  assert.ok(sentPrompts[2].includes('Site notes for shop.example.com:\n장바구니까지만'));
  assert.ok(!sentPrompts[2].includes('no longer apply on this host.'));
});

test('buildObservation formats siteNote and droppedSiteNoteHost in trusted zone', () => {
  const withNote = buildObservation({
    step: 2,
    url: 'https://pay.example.com/',
    title: 'Pay',
    snapshotText: 'Body',
    interactiveElements: [],
    siteNote: { host: 'pay.example.com', note: '카드 선택만 해' },
  });
  assert.ok(withNote.includes('Site notes for pay.example.com:\n카드 선택만 해'));

  const dropped = buildObservation({
    step: 2,
    url: 'https://other.example.com/',
    title: 'Other',
    snapshotText: 'Body',
    interactiveElements: [],
    droppedSiteNoteHost: 'shop.example.com',
  });
  assert.ok(dropped.includes('Site notes for shop.example.com no longer apply on this host.'));
});

test('AgentLoop attaches siteNote for scheduled runs on matching host, drops after navigation, and redacts secret values', async () => {
  const SECRET = 'Vault-Secret-99!';
  const prevChrome = globalThis.chrome;
  const queries = [];
  let currentUrl = 'https://shop.example.com/cart';
  globalThis.chrome = {
    storage: {
      local: {
        get: async (key) => {
          if (key === 'secretValues') {
            return { secretValues: [{ name: 'apiKey', value: SECRET, domains: ['shop.example.com'] }] };
          }
          if (key === 'siteNotes') {
            return {
              siteNotes: [
                { host: 'shop.example.com', note: `키 ${SECRET} 쓰지 말고 장바구니까지만`, updatedAt: 1 },
                { host: 'pay.example.com', note: '결제 직전에 멈춰', updatedAt: 2 },
              ],
            };
          }
          return {};
        },
      },
    },
    tabs: {
      get: async (id) => ({ id, url: currentUrl, title: 'Page', windowId: 1 }),
      query: async () => [{ id: 42, url: currentUrl, title: 'Page', windowId: 1 }],
    },
  };

  try {
    const bridgeClient = {
      queryAction: async (payload) => {
        queries.push(payload);
        if (queries.length === 1) {
          currentUrl = 'https://sub.shop.example.com/step2';
          return { success: true, action: { action: 'wait', timeoutMs: 10 } };
        }
        return { success: true, action: { action: 'done', message: '완료' } };
      },
      stop: () => {},
    };

    const loop = new AgentLoop({
      isScheduled: true,
      maxSteps: 5,
      onStatusChange: () => {},
      onObservation: () => {},
    });
    loop.cdpController = {
      attach: async () => {},
      detach: async () => {},
      takeSnapshot: async () => ({
        url: currentUrl,
        title: 'Page',
        visibleText: 'Hello',
        interactiveElements: [],
      }),
      getLogs: () => ({ consoleText: '', networkText: '' }),
      recordAction: () => {},
      getModelShotInfo: () => null,
    };

    const result = await loop.start({
      goal: '장바구니 확인',
      targetTabId: 42,
      bridgeClient,
      model: 'gemini-2.5-pro',
      effort: 'low',
      scope: 'browser',
      userInstructions: '',
      isScheduled: true,
    });

    assert.strictEqual(result.success, true);
    assert.strictEqual(queries.length, 2);
    assert.deepStrictEqual(queries[0].siteNote, {
      host: 'shop.example.com',
      note: '키 {{secret:apiKey}} 쓰지 말고 장바구니까지만',
    });
    assert.ok(!JSON.stringify(queries[0]).includes(SECRET));
    assert.strictEqual(queries[1].siteNote, null);
    assert.strictEqual('siteNote' in buildQueryActionPayload(queries[1]), false);
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test('withSiteNotesLock takes the agy-site-notes lock when available and runs the task directly otherwise', async () => {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const requested = [];
  try {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        locks: {
          request: (name, task) => {
            requested.push(name);
            return task();
          },
        },
      },
    });
    assert.strictEqual(await withSiteNotesLock(async () => 'locked'), 'locked');
    assert.deepStrictEqual(requested, ['agy-site-notes']);

    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {} });
    assert.strictEqual(await withSiteNotesLock(async () => 'unlocked'), 'unlocked');
    assert.deepStrictEqual(requested, ['agy-site-notes']);
  } finally {
    Object.defineProperty(globalThis, 'navigator', originalNavigator);
  }
});


test('reissued observations repeat a site note or release after a failed turn', async () => {
  const session = new AgySession({ goal: '쇼핑', agyPath: 'agy' });
  session.proc = { exitCode: null, killed: false };
  const prompts = [];
  let failure;
  session.exchange = async (parts, _signal, onCommit) => {
    onCommit();
    prompts.push(parts.map((part) => part.text).join('\n'));
    if (failure) throw failure;
    return { action: 'wait', timeoutMs: 100 };
  };
  const base = { url: 'https://shop.example.com/item', snapshotText: 'Item', interactiveElements: [] };
  const note = { host: 'shop.example.com', note: '장바구니까지만' };
  await session.turn({ ...base, step: 1 });
  failure = Object.assign(new Error('paused'), { code: 'PAUSED' });
  await assert.rejects(session.turn({ ...base, step: 2, siteNote: note }), /paused/);
  failure = undefined;
  session.abortedTurnWritten = true;
  await session.turn({ ...base, step: 3, siteNote: note });
  assert.match(prompts.at(-1), /Site notes for shop.example.com:\n장바구니까지만/);
  failure = Object.assign(new Error('upstream'), { upstreamError: true });
  await assert.rejects(session.turn({ ...base, step: 4 }, undefined, undefined, { bypassReuse: true }), /upstream/);
  failure = undefined;
  await session.turn({ ...base, step: 5 }, undefined, undefined, { bypassReuse: true });
  assert.match(prompts.at(-1), /Site notes for shop.example.com no longer apply/);
});
