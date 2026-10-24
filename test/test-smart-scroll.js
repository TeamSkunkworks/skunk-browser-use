import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { buildSmartScrollScript } from '../extension/agent/cdp-controller.js';

test('smart scroll follows shadow roots, slots, and edge containers', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    const run = (deltaY) => page.evaluate((script) => eval(script), buildSmartScrollScript(0, deltaY));

    await page.setContent('<style>html,body{margin:0;height:100%;overflow:hidden}</style><div id="host"></div>');
    await page.evaluate(() => {
      const outer = document.getElementById('host').attachShadow({ mode: 'open' });
      outer.innerHTML = '<div id="nested" style="height:100vh"></div>';
      const inner = outer.getElementById('nested').attachShadow({ mode: 'open' });
      inner.innerHTML = '<div id="scroller" style="height:100vh;overflow:auto"><div style="height:2000px"></div></div>';
    });
    const nestedPosition = () => page.evaluate(() => document.getElementById('host').shadowRoot.getElementById('nested').shadowRoot.getElementById('scroller').scrollTop);
    assert.deepEqual(await run(400), { ok: true, target: 'container', moved: true });
    assert.equal(await nestedPosition(), 400);
    assert.deepEqual(await run(-400), { ok: true, target: 'container', moved: true });
    assert.equal(await nestedPosition(), 0);
    assert.deepEqual(await run(-400), { ok: true, target: 'window', moved: false });

    await page.setContent('<style>html,body{margin:0;height:100%;overflow:hidden}#small{display:block;width:100px;height:100px}#host{display:block;width:300px;height:500px}</style><div id="small"></div><div id="host"></div>');
    await page.evaluate(() => {
      const small = document.getElementById('small').attachShadow({ mode: 'open' });
      small.innerHTML = '<div id="scroller" style="height:100px;overflow:auto"><div style="height:1000px"></div></div>';
      const root = document.getElementById('host').attachShadow({ mode: 'open' });
      root.innerHTML = '<div id="scroller" style="height:500px;overflow:auto"><div style="height:2000px"></div></div>';
    });
    assert.deepEqual(await run(300), { ok: true, target: 'container', moved: true });
    assert.equal(await page.evaluate(() => document.getElementById('host').shadowRoot.getElementById('scroller').scrollTop), 300);
    assert.equal(await page.evaluate(() => document.getElementById('small').shadowRoot.getElementById('scroller').scrollTop), 0);

    await page.setContent('<style>html,body{margin:0}#outer{height:600px;overflow:auto}#inner{height:600px;overflow:auto}</style><div id="outer"><div id="inner"><div style="height:1000px"></div></div><div style="height:1000px"></div></div>');
    await page.evaluate(() => { document.getElementById('inner').scrollTop = 100000; });
    assert.deepEqual(await run(300), { ok: true, target: 'container', moved: true });
    assert.equal(await page.evaluate(() => document.getElementById('outer').scrollTop), 300);
    assert.equal(await page.evaluate(() => document.getElementById('inner').scrollTop), 400);

    await page.setContent('<style>html,body{margin:0}#host{display:block;height:600px}</style><div id="host"><div id="item" style="height:600px">item</div></div>');
    await page.evaluate(() => {
      const root = document.getElementById('host').attachShadow({ mode: 'open' });
      root.innerHTML = '<div id="scroller" style="height:600px;overflow:auto"><slot></slot><div style="height:1500px"></div></div>';
    });
    assert.deepEqual(await run(300), { ok: true, target: 'container', moved: true });
    assert.equal(await page.evaluate(() => document.getElementById('host').shadowRoot.getElementById('scroller').scrollTop), 300);

    await page.setContent('<style>html,body{margin:0;height:100%;overflow:hidden}</style><div>Fixed page</div>');
    assert.deepEqual(await run(300), { ok: true, target: 'window', moved: false });

    await page.setContent('<div style="height:2000px">Scrollable page</div>');
    assert.deepEqual(await run(300), { ok: true, target: 'window', moved: true });
    assert.equal(await page.evaluate(() => window.scrollY), 300);
  } finally {
    await browser.close();
  }
});
