import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { buildSmartScrollScript } from '../extension/agent/cdp-controller.js';

test('scrolls inside open shadow roots and reports when nothing moves', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    await page.setContent('<style>html,body{margin:0;height:100%;overflow:hidden}</style><div id="host"></div>');
    await page.evaluate(() => {
      const outer = document.getElementById('host').attachShadow({ mode: 'open' });
      outer.innerHTML = '<div id="nested" style="height:100vh"></div>';
      const inner = outer.getElementById('nested').attachShadow({ mode: 'open' });
      inner.innerHTML = '<div id="scroller" style="height:100vh;overflow:auto"><div style="height:2000px"></div></div>';
    });
    const run = (amount) => page.evaluate((script) => eval(script), buildSmartScrollScript(0, amount));
    const position = () => page.evaluate(() => document.getElementById('host').shadowRoot.getElementById('nested').shadowRoot.getElementById('scroller').scrollTop);
    assert.deepEqual(await run(400), { ok: true, target: 'container' });
    assert.equal(await position(), 400);
    assert.deepEqual(await run(-400), { ok: true, target: 'container' });
    assert.equal(await position(), 0);
    assert.deepEqual(await run(-400), { ok: false, target: 'container', reason: 'no_scroll' });

    await page.setContent('<style>html,body{margin:0;height:100%;overflow:hidden}#small{display:block;width:100px;height:100px}#host{display:block;width:300px;height:500px}</style><div id="small"></div><div id="host"></div>');
    await page.evaluate(() => {
      const small = document.getElementById('small').attachShadow({ mode: 'open' });
      small.innerHTML = '<div id="scroller" style="height:100px;overflow:auto"><div style="height:1000px"></div></div>';
      const root = document.getElementById('host').attachShadow({ mode: 'open' });
      root.innerHTML = '<div id="scroller" style="height:500px;overflow:auto"><div style="height:2000px"></div></div>';
    });
    assert.deepEqual(await run(300), { ok: true, target: 'container' });
    assert.equal(await page.evaluate(() => document.getElementById('host').shadowRoot.getElementById('scroller').scrollTop), 300);
    assert.equal(await page.evaluate(() => document.getElementById('small').shadowRoot.getElementById('scroller').scrollTop), 0);

    await page.setContent('<style>html,body{margin:0;height:100%;overflow:hidden}</style><div>Fixed page</div>');
    assert.deepEqual(await run(300), { ok: false, target: 'window', reason: 'no_scroll' });

    await page.setContent('<div style="height:2000px">Scrollable page</div>');
    assert.deepEqual(await run(300), { ok: true, target: 'window' });
    assert.equal(await page.evaluate(() => window.scrollY), 300);
  } finally {
    await browser.close();
  }
});
