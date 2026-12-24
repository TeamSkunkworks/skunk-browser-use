import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import test, { before, after, describe } from 'node:test';
import timersPromises from 'node:timers/promises';
import { chromium } from 'playwright';
import { CdpController } from '../extension/agent/cdp/cdp-controller.js';

const chromeStore = new AsyncLocalStorage();
let browser;
let originalChrome;

before(async () => {
  originalChrome = globalThis.chrome;
  globalThis.chrome = new Proxy({}, {
    get(_target, prop) {
      return chromeStore.getStore()?.[prop];
    },
    set(_target, prop, value) {
      const store = chromeStore.getStore();
      if (!store) return false;
      store[prop] = value;
      return true;
    },
    has(_target, prop) {
      return prop in (chromeStore.getStore() || {});
    },
  });
  browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL, timeout: 15000 });
});

after(async () => {
  try {
    await browser?.close();
  } finally {
    globalThis.chrome = originalChrome;
  }
}, { timeout: 60000 });

async function withController(t, scenario) {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.setContent('<button data-agy-ref="1">Ready</button>');
    const session = await page.context().newCDPSession(page);
    await session.send('Runtime.enable');
    const calls = [];
    const runtime = {};
    const chromeShim = {
      runtime,
      debugger: {
        sendCommand(target, method, params, callback) {
          calls.push({ target, method, params });
          session.send(method, params).then(
            (result) => chromeStore.run(chromeShim, () => callback(result)),
            (error) => {
              runtime.lastError = { message: error.message };
              try {
                chromeStore.run(chromeShim, () => callback());
              } finally {
                delete runtime.lastError;
              }
            },
          );
        },
      },
    };
    await chromeStore.run(chromeShim, async () => {
      const ctl = new CdpController();
      ctl.session = { tabId: 1, target: { tabId: 1 } };
      await scenario({ ctl, page, session, calls });
    });
  } finally {
    await context.close();
  }
}

async function blockMainThread(session, duration) {
  const started = new Promise((resolve) => {
    const onConsole = (event) => {
      if (event.args[0]?.value !== 'wait-deadline-busy') return;
      session.off('Runtime.consoleAPICalled', onConsole);
      resolve();
    };
    session.on('Runtime.consoleAPICalled', onConsole);
  });
  const finished = session.send('Runtime.evaluate', {
    expression: `console.debug('wait-deadline-busy'); { const end = performance.now() + ${duration}; while (performance.now() < end) {} }`,
  }).catch((error) => ({ error }));
  await started;
  return { finished };
}

describe('wait deadline chromium busy', { concurrency: 1 }, () => {
for (const scenario of [
  { phase: 'scope', args: { text: 'never-appears-xyz' }, duration: 15000, commandTimeoutMs: 60000 },
  { phase: 'probe', args: { ref: 999 }, duration: 6000, commandTimeoutMs: 3000 },
  { phase: 'scope', args: { ref: 999 }, duration: 2500, commandTimeoutMs: 3000 },
  { phase: 'probe', args: { text: 'never-appears-xyz' }, duration: 2500, commandTimeoutMs: 60000 },
]) {
  test(`busy Chromium ${scenario.phase}: ${JSON.stringify(scenario.args)}, command timeout ${scenario.commandTimeoutMs}ms`, { timeout: 25000 }, async (t) => {
    await withController(t, async ({ ctl, session, calls }) => {
      ctl.commandTimeoutMs = scenario.commandTimeoutMs;
      let busy;
      if (scenario.phase === 'scope') {
        busy = await blockMainThread(session, scenario.duration);
      } else {
        const scopeFor = ctl.scopeFor.bind(ctl);
        ctl.scopeFor = async (...args) => {
          const scoped = await scopeFor(...args);
          busy = await blockMainThread(session, scenario.duration);
          return scoped;
        };
      }
      const started = Date.now();
      assert.deepEqual(await ctl.waitFor(1, { ...scenario.args, timeoutMs: 1000 }), { ok: false, reason: 'timeout' });
      const elapsed = Date.now() - started;
      t.diagnostic(`timeoutMs=1000, busy=${scenario.duration}ms, elapsed=${elapsed}ms`);
      assert.ok(elapsed >= 900 && elapsed < scenario.duration, `${elapsed}ms`);
      assert.equal(ctl._dialogWaiters.size, 0);
      const sent = calls.length;
      assert.ok(busy);
      await busy.finished;
      await timersPromises.setTimeout(50);
      assert.equal(calls.length, sent, 'unblocking the page must not send any more commands');
      assert.equal(ctl._dialogWaiters.size, 0);
    });
  });
}
});

test('Chromium wait preserves visible, hidden, ref, url and dynamically attached frame behavior', { timeout: 15000 }, async (t) => {
  await withController(t, async ({ ctl, page }) => {
    assert.equal((await ctl.waitFor(1, { text: 'Ready', timeoutMs: 1000 })).ok, true);
    assert.equal((await ctl.waitFor(1, { ref: 1, timeoutMs: 1000 })).ok, true);
    assert.equal((await ctl.waitFor(1, { url: 'about:blank', timeoutMs: 1000 })).ok, true);
    assert.equal((await ctl.waitFor(1, { text: 'Missing', state: 'hidden', timeoutMs: 1000 })).ok, true);
    assert.deepEqual(await ctl.waitFor(1, { text: 'Ready', state: 'hidden', timeoutMs: 200 }), { ok: false, reason: 'timeout' });
    await page.evaluate(() => {
      const host = document.createElement('div');
      document.body.append(host);
      host.attachShadow({ mode: 'open' }).innerHTML = '<p>Shadow ready</p>';
      setTimeout(() => {
        const frame = document.createElement('iframe');
        frame.srcdoc = '<p>Frame ready</p>';
        document.body.append(frame);
      }, 200);
    });
    assert.equal((await ctl.waitFor(1, { text: 'Shadow ready', timeoutMs: 1000 })).ok, true);
    assert.equal((await ctl.waitFor(1, { text: 'Frame ready', timeoutMs: 1000 })).ok, true);
    assert.equal((await ctl.waitFor(1, { text: 'Frame ready', state: 'hidden', timeoutMs: 1000 })).reason, 'timeout');
  });
});

test('Chromium wait matches selected option labels, not other choices', { timeout: 5000 }, async (t) => {
  await withController(t, async ({ ctl, page }) => {
    await page.setContent(`
      <select>
        <option value="one" label="First choice" selected>Fallback wording</option>
        <optgroup label="Other">
          <option value="two">Second choice</option>
        </optgroup>
      </select>
    `);
    const waitText = (text, state = 'visible') => ctl.waitFor(1, { text, state, timeoutMs: 500 });
    assert.deepEqual(await waitText('First choice'), { ok: true, detail: 'visible' });
    assert.deepEqual(await waitText('Fallback wording', 'hidden'), { ok: true, detail: 'hidden' });
    assert.deepEqual(await waitText('Second choice', 'hidden'), { ok: true, detail: 'hidden' });
    await page.locator('select').selectOption('two');
    assert.deepEqual(await waitText('Second choice'), { ok: true, detail: 'visible' });
    assert.deepEqual(await waitText('First choice', 'hidden'), { ok: true, detail: 'hidden' });
  });
});

test('Chromium wait uses image-map geometry and ignores transparent content', { timeout: 5000 }, async (t) => {
  await withController(t, async ({ ctl, page }) => {
    await page.setContent(`
      <div id="image-host">
        <img usemap="#menu" width="100" height="80"
             src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7">
      </div>
      <map name="menu">
        <area data-agy-ref="1" shape="rect" coords="0,0,50,40" href="#region">
        <area data-agy-ref="2" shape="rect" coords="0,0,0,40" href="#empty">
      </map>
      <button data-agy-ref="3" style="opacity:0">Transparent button</button>
      <div id="fade" style="opacity:0">
        <main><button data-agy-ref="4">Transparent panel</button></main>
        <iframe srcdoc="<p>Transparent frame</p>"></iframe>
      </div>
    `);
    const wait = (conditions) => ctl.waitFor(1, { timeoutMs: 500, ...conditions });
    assert.deepEqual(await wait({ ref: 1 }), { ok: true, detail: 'visible' });
    for (const ref of [2, 3, 4]) {
      assert.deepEqual(await wait({ ref, state: 'hidden' }), { ok: true, detail: 'hidden' });
    }
    for (const text of ['Transparent panel', 'Transparent frame']) {
      assert.deepEqual(await wait({ text, state: 'hidden' }), { ok: true, detail: 'hidden' });
    }
    await page.evaluate(() => {
      document.getElementById('image-host').style.opacity = '0';
      document.getElementById('fade').style.opacity = '1';
    });
    assert.deepEqual(await wait({ ref: 1, state: 'hidden' }), { ok: true, detail: 'hidden' });
    assert.deepEqual(await wait({ ref: 4, text: 'Transparent panel' }), { ok: true, detail: 'visible' });
    assert.deepEqual(await wait({ text: 'Transparent frame' }), { ok: true, detail: 'visible' });
  });
});

test('Chromium wait masks retained sensitive fields in the page and child frames', { timeout: 5000 }, async (t) => {
  await withController(t, async ({ ctl, page }) => {
    const mainValue = 'granite meadow';
    const frameValue = 'copper meadow';
    await page.route('https://wait.test/**', (route) => route.fulfill({
      contentType: 'text/html',
      body: new URL(route.request().url()).pathname === '/frame'
        ? `<div id="frame-entry" contenteditable>${frameValue}</div><p>Frame notice</p>`
        : `<div id="page-entry" contenteditable>${mainValue}</div><iframe src="/frame"></iframe>`,
    }));
    await page.goto('https://wait.test/');

    const stored = new Map();
    ctl.storedSecretsByTab.set(1, stored);
    ctl.rememberStoredSecrets(stored, 'main-value', [mainValue], { tag: 'div', id: 'page-entry' }, ['wait.test']);
    ctl.rememberStoredSecrets(stored, 'frame-value', [frameValue], { tag: 'div', id: 'frame-entry' }, ['wait.test']);
    const waitText = (text, state = 'visible') => ctl.waitFor(1, { text, state, timeoutMs: 500 });
    assert.deepEqual(await waitText(mainValue, 'hidden'), { ok: true, detail: 'hidden' });
    assert.deepEqual(await waitText(frameValue, 'hidden'), { ok: true, detail: 'hidden' });
    assert.deepEqual(await waitText('Frame notice'), { ok: true, detail: 'visible' });
  });
});
