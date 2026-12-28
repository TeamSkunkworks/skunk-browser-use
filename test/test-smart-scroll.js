import assert from 'node:assert/strict';
import os from 'node:os';
import { after, before, describe, test } from 'node:test';
import { chromium } from 'playwright';
import { CdpController } from '../extension/agent/cdp/cdp-controller.js';
import { buildScrollRefScript, buildSmartScrollScript } from '../extension/agent/page-scripts/scroll.js';
import { AgentLoop } from '../extension/agent/loop/agent-loop.js';
import { extractAndValidateAction } from '../bridge/backends/agy-client.js';

let browser;
before(async () => {
  browser = await chromium.launch({ headless: true });
});
after(async () => {
  await browser?.close();
});

async function withPage(options, scenario) {
  const context = await browser.newContext(options);
  try {
    const page = await context.newPage();
    await scenario(page);
  } finally {
    await context.close();
  }
}

describe('smart scroll', { concurrency: Math.min(5, Math.max(2, os.availableParallelism())) }, () => {
test('smart scroll follows shadow roots, slots, and edge containers', async () => {
  await withPage({ viewport: { width: 800, height: 600 } }, async (page) => {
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
  });
});

test('smart scroll only scans inside the modal, even when the page can scroll', async () => {
  await withPage({ viewport: { width: 800, height: 600 } }, async (page) => {
    await page.setContent(`
      <div id="background" style="width: 750px; height: 500px; overflow: auto">
        <div style="height: 1500px"></div>
      </div>
      <dialog id="modal" style="position: fixed; inset: 0 auto auto 0; margin: 0">
        <div id="foreground" style="width: 150px; height: 100px; overflow: auto">
          <div style="height: 500px"></div>
        </div>
      </dialog>
    `);
    await page.locator('#modal').evaluate((modal) => modal.showModal());
    const run = () => page.evaluate(buildSmartScrollScript(0, 100));
    assert.equal((await run()).moved, true);
    assert.equal(await page.locator('#foreground').evaluate((el) => el.scrollTop), 100);
    await page.locator('#foreground').evaluate((el) => { el.scrollTop = el.scrollHeight; });
    assert.equal((await run()).moved, false);
    await page.locator('#background').evaluate((el) => { el.style.marginBottom = '1000px'; });
    assert.deepEqual(await run(), { ok: true, target: 'container', moved: false });
    assert.equal(await page.locator('#background').evaluate((el) => el.scrollTop), 0);
    assert.equal(await page.evaluate(() => window.scrollY), 0);
  });
});

test('ref scroll preserves requested distances and reports movement at boundaries', async () => {
  await withPage({ viewport: { width: 800, height: 600 } }, async (page) => {
    const run = (dx, dy, ref = 1) => page.evaluate((script) => eval(script), buildScrollRefScript(ref, dx, dy));
    await page.setContent('<style>html{scroll-behavior:smooth}body{margin:0;width:2000px;height:3000px}button{position:absolute;top:1000px;left:1000px}</style><button data-agy-ref="1">Target</button>');
    assert.deepEqual(await run(0, 300), { ok: true, target: 'window', moved: true });
    assert.deepEqual(await page.evaluate(() => [scrollX, scrollY]), [0, 300]);
    assert.deepEqual(await run(300, 0), { ok: true, target: 'window', moved: true });
    assert.deepEqual(await page.evaluate(() => [scrollX, scrollY]), [300, 300]);
    assert.deepEqual(await run(-300, -300), { ok: true, target: 'window', moved: true });
    assert.deepEqual(await page.evaluate(() => [scrollX, scrollY]), [0, 0]);
    assert.deepEqual(await run(0, -300), { ok: true, target: 'window', moved: false });
    await page.evaluate(() => window.scrollTo({ top: 2300, behavior: 'instant' }));
    assert.deepEqual(await run(0, 300), { ok: true, target: 'window', moved: true });
    assert.equal(await page.evaluate(() => scrollY), 2400);
    assert.deepEqual(await run(0, 300), { ok: true, target: 'window', moved: false });
    assert.equal(await page.evaluate(() => scrollY), 2400);
    assert.deepEqual(await run(0, 300, 999), { ok: false, reason: 'not_found' });

    await page.setContent('<style>body{margin:0;height:3000px}#outer{margin-top:1000px;width:300px;height:200px;overflow:auto;scroll-behavior:smooth}#inner{width:1200px;height:800px}</style><div id="outer"><div id="inner"><button data-agy-ref="1">Target</button></div></div>');
    await page.evaluate(() => window.scrollTo({ top: 400, behavior: 'instant' }));
    const position = () => page.evaluate(() => {
      const outer = document.getElementById('outer');
      return [scrollY, outer.scrollLeft, outer.scrollTop];
    });
    assert.deepEqual(await run(100, 300), { ok: true, target: 'ref', moved: true });
    assert.deepEqual(await position(), [400, 100, 300]);
    assert.deepEqual(await run(-100, -300), { ok: true, target: 'ref', moved: true });
    assert.deepEqual(await position(), [400, 0, 0]);
    assert.deepEqual(await run(0, -300), { ok: true, target: 'window', moved: true });
    assert.deepEqual(await position(), [100, 0, 0]);
    assert.deepEqual(await run(0, 1000), { ok: true, target: 'ref', moved: true });
    assert.deepEqual(await position(), [100, 0, 600]);
    assert.deepEqual(await run(0, 300), { ok: true, target: 'window', moved: true });
    assert.deepEqual(await position(), [400, 0, 600]);
    await page.evaluate(() => document.getElementById('outer').setAttribute('data-agy-ref', '2'));
    assert.deepEqual(await run(0, -300, 2), { ok: true, target: 'ref', moved: true });
    assert.deepEqual(await position(), [400, 0, 300]);
  });
});

test('ref scroll moves the iframe viewport without moving the parent viewport', async () => {
  await withPage({}, async (page) => {
    await page.setContent('<!doctype html><body style="height:3000px"><iframe srcdoc="<!doctype html><body style=height:2000px><button data-agy-ref=1>Target</button>"></iframe>');
    await page.frameLocator('iframe').getByRole('button').waitFor();
    assert.deepEqual(await page.evaluate(buildScrollRefScript(1, 0, 300)), { ok: true, target: 'window', moved: true });
    assert.deepEqual(await page.evaluate(() => [scrollY, document.querySelector('iframe').contentWindow.scrollY]), [0, 300]);
  });
});

test('smart and ref scroll use visual left and right in an RTL scroller', async () => {
  await withPage({ viewport: { width: 800, height: 600 } }, async (page) => {
    for (const [build, target] of [
      [(dx) => buildSmartScrollScript(dx, 0), 'container'],
      [(dx) => buildScrollRefScript(1, dx, 0), 'ref'],
    ]) {
      await page.setContent('<!doctype html><style>body{margin:0}#box{width:800px;height:600px;overflow:auto}#content{width:1200px;height:100%}</style><div id="box" dir="rtl" data-agy-ref="1"><div id="content"></div></div>');
      for (const [dx, position, moved] of [[100, 0, false], [-200, -200, true], [100, -100, true], [-300, -400, true], [-100, -400, false], [100, -300, true]]) {
        assert.deepEqual(await page.evaluate(build(dx)), { ok: true, target: moved ? target : 'window', moved });
        assert.equal(await page.locator('#box').evaluate((box) => box.scrollLeft), position);
      }
    }

    await page.setContent('<!doctype html><html dir="rtl"><style>body{margin:0;width:1200px}#box{width:800px;height:200px;overflow:auto}#content{width:1200px;height:100%}</style><div id="box"><div id="content"></div></div>');
    const run = (dx) => page.evaluate(buildSmartScrollScript(dx, 0));
    assert.deepEqual(await run(-200), { ok: true, target: 'window', moved: true });
    assert.deepEqual(await run(100), { ok: true, target: 'window', moved: true });
    assert.deepEqual(await page.evaluate(() => [scrollX, document.getElementById('box').scrollLeft]), [-100, 0]);
  });
});

test('scroll actions preserve zero, default omitted or null amounts, and reject invalid amounts', async () => {
  await withPage({ viewport: { width: 800, height: 600 } }, async (page) => {
    await page.setContent('<style>body{margin:0;width:4000px;height:4000px}</style><div data-agy-ref="1">Target</div>');
    const controller = new CdpController();
    controller.withSession = async (_tabId, run) => run({});
    controller.scopeFor = async () => ({});
    controller.evaluateScoped = async (_target, _options, script) => page.evaluate((source) => eval(source), script);
    const loop = new AgentLoop({ cdpController: controller });
    loop.targetTabId = 1;
    for (const amount of [0, '0']) {
      for (const direction of ['down', 'up', 'left', 'right']) {
        for (const ref of [undefined, 1]) {
          await page.evaluate(() => window.scrollTo(200, 200));
          const action = extractAndValidateAction({ action: 'scroll', direction, amount, ref });
          const result = await loop.dispatchAction(action);
          assert.equal(result.ok, true);
          assert.equal(result.moved, false);
          assert.deepEqual(await page.evaluate(() => [scrollX, scrollY]), [200, 200]);
        }
      }
    }
    for (const amount of [undefined, null]) {
      await page.evaluate(() => window.scrollTo(0, 0));
      const action = extractAndValidateAction({ action: 'scroll', direction: 'down', amount });
      assert.equal((await loop.dispatchAction(action)).ok, true);
      assert.equal(await page.evaluate(() => scrollY), 300);
    }
    for (const amount of [-1, NaN, Infinity, '500px', '', true, 1.5]) {
      assert.deepEqual(await loop.dispatchAction({ action: 'scroll', amount }), { ok: false, reason: 'bad_amount' });
      assert.equal(await page.evaluate(() => scrollY), 300);
    }
  });
});

test('smart scroll scans inner containers when root or propagated body overflow is hidden or clip', async () => {
  await withPage({ viewport: { width: 800, height: 600 } }, async (page) => {
    const run = (dx, dy) => page.evaluate((script) => eval(script), buildSmartScrollScript(dx, dy));

    for (const style of [
      'html{overflow:hidden;height:100vh}body{margin:0}',
      'html{overflow:clip;height:100vh}body{margin:0}',
      'body{overflow:hidden;height:100vh;margin:0}',
      'html{overflow:hidden;height:100vh}body{overflow:auto;margin:0}',
    ]) {
      await page.setContent(`
        <style>${style} main{position:fixed;left:0;top:0;width:250px;height:400px;overflow-y:auto}</style>
        <div style="position:absolute;top:1500px;width:10px;height:10px"></div>
        <main id="scroller"><div style="height:1200px"></div></main>
      `);
      assert.deepEqual(await run(0, 300), { ok: true, target: 'container', moved: true }, style);
      assert.equal(await page.locator('#scroller').evaluate((el) => el.scrollTop), 300, style);
      assert.equal(await page.evaluate(() => window.scrollY), 0, style);
    }

    for (const style of [
      'html{overflow-x:hidden}body{margin:0}',
      'html{overflow-x:clip}body{margin:0}',
    ]) {
      await page.setContent(`
        <style>${style} main{position:fixed;left:0;top:0;width:250px;height:400px;overflow-x:auto}</style>
        <div style="position:absolute;left:1500px;width:10px;height:10px"></div>
        <main id="scroller"><div style="width:1200px;height:100px"></div></main>
      `);
      assert.deepEqual(await run(300, 0), { ok: true, target: 'container', moved: true }, style);
      assert.equal(await page.locator('#scroller').evaluate((el) => el.scrollLeft), 300, style);
      assert.equal(await page.evaluate(() => window.scrollX), 0, style);
    }
  });
});

test('smart scroll uses the viewport when only the other axis is hidden or clip', async () => {
  await withPage({ viewport: { width: 800, height: 600 } }, async (page) => {
    for (const overflow of ['hidden', 'clip']) {
      for (const axis of ['x', 'y']) {
        const dx = axis === 'y' ? 300 : 0;
        const dy = axis === 'x' ? 300 : 0;
        await page.setContent(`
          <!doctype html>
          <style>
            html{overflow-${axis}:${overflow}}body{margin:0}
            main{position:fixed;left:0;top:0;width:250px;height:250px;overflow:auto}
          </style>
          <div style="width:1500px;height:1500px"></div>
          <main id="scroller"><div style="width:1200px;height:1200px"></div></main>
        `);
        await page.evaluate(() => window.scrollTo(0, 0));
        assert.deepEqual(await page.evaluate(buildSmartScrollScript(dx, dy)), { ok: true, target: 'window', moved: true });
        assert.deepEqual(await page.evaluate(() => [scrollX, scrollY]), [dx, dy]);
        assert.deepEqual(await page.locator('#scroller').evaluate((el) => [el.scrollLeft, el.scrollTop]), [0, 0]);
      }
    }
  });
});

test('scroll script builders sanitize fractional, non-finite, and invalid deltas', () => {
  for (const [build, args, expectedX, expectedY] of [
    [buildSmartScrollScript, [1.5, NaN], 1, 0],
    [buildSmartScrollScript, [-2.9, Infinity], -2, 0],
    [buildSmartScrollScript, ['0}); alert(1); ({', '5'], 0, 5],
    [buildScrollRefScript, [1, -1.5, -Infinity], -1, 0],
    [buildScrollRefScript, [1, '0}); alert(1); ({', '5'], 0, 5],
  ]) {
    const script = build(...args);
    assert.ok(script.includes(`const dx = ${expectedX};`));
    assert.ok(script.includes(`const dy = ${expectedY};`));
    assert.ok(!script.includes('alert(1)'));
    assert.doesNotThrow(() => new Function(script));
  }
});
});
