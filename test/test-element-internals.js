import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import os from 'node:os';
import { after, before, describe, test } from 'node:test';
import { chromium } from 'playwright';
import { CdpController, CUSTOM_ROLE_ELEMENT_LIMIT } from '../extension/agent/cdp/cdp-controller.js';
import { formatObservationLines } from '../extension/agent/snapshot/dom-snapshot.js';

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
  browser = await chromium.launch({ headless: true });
});

after(async () => {
  try {
    await browser?.close();
  } finally {
    globalThis.chrome = originalChrome;
  }
});

async function withController(scenario) {
  const runtime = { lastError: undefined };
  const calls = [];
  const context = await browser.newContext();
  let ctl;
  try {
    const page = await context.newPage();
    const session = await context.newCDPSession(page);
    const chromeShim = {
      runtime,
      debugger: {
        attach: async () => {},
        detach: async () => {},
        sendCommand(target, method, params, callback) {
          calls.push({ target, method, params });
          session.send(method, params).then(
            (result) => chromeStore.run(chromeShim, () => callback(result)),
            (error) => {
              runtime.lastError = { message: error.message };
              try {
                chromeStore.run(chromeShim, () => callback());
              } finally {
                runtime.lastError = undefined;
              }
            },
          );
        },
      },
    };
    await chromeStore.run(chromeShim, async () => {
      ctl = new CdpController();
      await ctl.beginSession(1);
      try {
        await scenario({ page, ctl, calls });
      } finally {
        await ctl.endSession();
      }
    });
  } finally {
    await context.close();
  }
}

const DEFINE_BUTTON = `
window.internals = new Map();
customElements.define('x-btn', class extends HTMLElement {
  constructor() {
    super();
    const internals = this.attachInternals();
    internals.role = 'button';
    window.internals.set(this, internals);
    this.addEventListener('click', () => { document.body.dataset.clicked = this.id; });
  }
});`;

function byId(snapshot, id) {
  return snapshot.interactiveElements.find((element) => element.id === id);
}

describe('element internals', { concurrency: Math.min(4, Math.max(2, os.availableParallelism())) }, () => {
test('generated text contributes to button names in rendered order', async () => {
  await withController(async ({ page, ctl }) => {
    await page.setContent(`<style>
      #cssonly::before { content: "Download report"; }
      #mixed::before { content: "Save "; }
      #mixed span::after { content: " now"; }
      #mixed::after { content: "!"; }
      #explicit::before { content: "Ignored"; }
      #hidden::before { content: "Hidden"; display: none; }
      #vis::before { content: "Ghost"; visibility: hidden; }
      #escaped::before { content: 'Say "hello"'; }
      #multilit::before { content: "[" "]"; }
      #countercontent { counter-reset: item 1; }
      #countercontent::before { content: counter(item); }
      #mixedcounter { counter-reset: item 1; }
      #mixedcounter::before { content: "[" counter(item) "]"; }
      #p1::before { content: "• "; }
      #p2::before { content: "[draft] "; }
    </style>
    <button id="cssonly"></button>
    <button id="mixed"><span>file</span></button>
    <button id="explicit" aria-label="Actual"></button>
    <button id="hidden" title="Fallback"></button>
    <button id="vis"></button>
    <button id="escaped"></button>
    <button id="multilit"></button>
    <button id="countercontent"></button>
    <button id="mixedcounter"></button>
    <div id="editor" contenteditable="true"><p id="p1">hello world</p><p id="p2">second line</p></div>`);
    const snapshot = await ctl.takeSnapshot(1);
    const line = (id) => formatObservationLines([byId(snapshot, id)]);
    assert.match(line('cssonly'), /\[\d+\] button "Download report"/);
    assert.match(line('mixed'), /\[\d+\] button "Save file now!"/);
    assert.match(line('explicit'), /\[\d+\] button "Actual"/);
    assert.match(line('hidden'), /\[\d+\] button "Fallback"/);
    assert.match(line('vis'), /\[\d+\] button ""/);
    assert.match(line('escaped'), /\[\d+\] button "Say \\"hello\\""/);
    assert.match(line('multilit'), /\[\d+\] button "\[\]"/);
    assert.match(line('countercontent'), /\[\d+\] button ""/);
    assert.match(line('mixedcounter'), /\[\d+\] button ""/);
    assert.match(line('editor'), /^\[\d+\] textbox "hello worldsecond line"$/);
  });
});

test('ElementInternals roles expose tabindex-free buttons without inventing interactive custom elements', async () => {
  await withController(async ({ page, ctl, calls }) => {
    await page.setContent(`<style>x-btn,x-static{display:inline-block;padding:8px}x-btn[hidden]{display:none}</style>
<x-btn id="draft" tabindex="0">Save draft</x-btn><x-btn id="publish">Publish</x-btn>
<x-btn id="overridden" role="img">Decorative</x-btn><x-static id="static">Static content</x-static>
<x-btn id="hidden" hidden>Hidden action</x-btn><div inert><x-btn id="inert">Blocked action</x-btn></div>
<button id="native">Native action</button><div role="button" id="explicit">Explicit action</div>
<svg><font-face id="svg"></font-face></svg><x-undef id="undef">Undefined</x-undef>
<div id="host"></div><script>${DEFINE_BUTTON}
customElements.define('x-static', class extends HTMLElement {});
document.getElementById('host').attachShadow({mode:'open'}).innerHTML = '<x-btn id="shadow">Shadow publish</x-btn><button id="shadow-native">Shadow native</button>';
</script>`);
    const snapshot = await ctl.takeSnapshot(1);
    for (const id of ['draft', 'publish', 'native', 'explicit', 'shadow', 'shadow-native']) {
      assert.ok(byId(snapshot, id)?.ref, `${id} needs a ref`);
      assert.equal(byId(snapshot, id).role, 'button');
    }
    for (const id of ['static', 'overridden', 'hidden', 'inert', 'undef']) assert.equal(byId(snapshot, id), undefined, id);
    assert.match(formatObservationLines(snapshot.interactiveElements), /\[\d+\] button "Publish"/);
    assert.equal(await page.$eval('#publish', (el) => el.hasAttribute('tabindex')), false);
    assert.equal(await page.$eval('#publish', (el) => el.hasAttribute('role')), false);
    assert.equal(calls.filter(({ method }) => method === 'Accessibility.getPartialAXTree').length, 6);
    assert.ok(!calls.some(({ method }) => method === 'Accessibility.getFullAXTree' || method === 'Accessibility.queryAXTree'));
    const groups = calls.filter(({ method }) => method === 'Runtime.releaseObjectGroup');
    assert.ok(groups.length > 0);
    assert.equal(new Set(groups.map(({ params }) => params.objectGroup)).size, groups.length);
    const clicked = await ctl.click(1, { ref: byId(snapshot, 'publish').ref });
    assert.equal(clicked.ok, true, JSON.stringify(clicked));
    assert.equal(await page.getAttribute('body', 'data-clicked'), 'publish');
  });
});

test('internal role changes invalidate cached observations and explicit roles keep precedence', async () => {
  await withController(async ({ page, ctl }) => {
    await page.setContent(`<x-btn id="publish">Publish</x-btn><x-btn id="promoted">Promote</x-btn><script>${DEFINE_BUTTON}
window.internals.get(document.getElementById('promoted')).role = 'generic';
</script>`);
    const first = await ctl.takeSnapshot(1);
    assert.ok(byId(first, 'publish')?.ref);
    assert.equal(byId(first, 'promoted'), undefined);
    const stable = await ctl.takeSnapshot(1);
    assert.equal(byId(stable, 'publish').ref, byId(first, 'publish').ref);
    await page.evaluate(() => {
      window.internals.get(document.getElementById('publish')).role = 'generic';
      window.internals.get(document.getElementById('promoted')).role = 'button';
    });
    const changed = await ctl.takeSnapshot(1);
    assert.equal(byId(changed, 'publish'), undefined);
    assert.equal(byId(changed, 'promoted')?.role, 'button');
    assert.ok(byId(changed, 'promoted')?.ref);
    await page.$eval('#promoted', (el) => el.setAttribute('role', 'img'));
    assert.equal(byId(await ctl.takeSnapshot(1), 'promoted'), undefined);
    await page.$eval('#promoted', (el) => el.setAttribute('role', 'button'));
    assert.equal(byId(await ctl.takeSnapshot(1), 'promoted')?.role, 'button');
  });
});

test('internal roles survive same-origin frame and isolated child-frame snapshot traversal', async () => {
  await withController(async ({ page, ctl }) => {
    await page.setContent('<iframe id="frame" style="width:500px;height:150px"></iframe>');
    const frame = page.frames().find((item) => item !== page.mainFrame());
    await frame.setContent(`<x-btn id="frame-button">Frame publish</x-btn><script>${DEFINE_BUTTON}</script>`);
    const snapshot = await ctl.takeSnapshot(1);
    const button = byId(snapshot, 'frame-button');
    assert.equal(button?.role, 'button');
    assert.ok(button?.ref);
    assert.match(formatObservationLines(snapshot.interactiveElements), /\[\d+\] button "Frame publish"/);
    const tree = await ctl.sendCommand({ tabId: 1 }, 'Page.getFrameTree', {});
    const frameId = tree.frameTree.childFrames[0].frame.id;
    const world = await ctl.sendCommand({ tabId: 1 }, 'Page.createIsolatedWorld', { frameId, worldName: 'agy-internals-test' });
    const inner = await ctl.readDomSnapshot({ target: { tabId: 1 }, contextId: world.executionContextId }, { stableRefs: true, refBase: 1000 });
    assert.equal(byId(inner, 'frame-button')?.role, 'button');
    assert.ok(byId(inner, 'frame-button')?.ref > 1000);
  });
});

test('many defined custom elements are classified by role queries instead of one tree per element', async () => {
  await withController(async ({ page, ctl, calls }) => {
    const extras = Array.from({ length: CUSTOM_ROLE_ELEMENT_LIMIT }, (_, index) => `<x-static id="s${index}">Item ${index}</x-static>`).join('');
    await page.setContent(`<style>x-btn,x-static{display:inline-block;padding:4px}</style>
<x-btn id="publish">Publish</x-btn>${extras}<script>${DEFINE_BUTTON}
customElements.define('x-static', class extends HTMLElement {});
</script>`);
    const snapshot = await ctl.takeSnapshot(1);
    assert.equal(byId(snapshot, 'publish')?.role, 'button');
    assert.ok(byId(snapshot, 'publish')?.ref);
    assert.equal(calls.filter(({ method }) => method === 'Accessibility.getPartialAXTree').length, 0);
    assert.ok(calls.some(({ method, params }) => method === 'Accessibility.queryAXTree' && params.role === 'button'));
    assert.ok(!calls.some(({ method }) => method === 'Accessibility.getFullAXTree'));
    await page.evaluate(() => {
      window.internals.get(document.getElementById('publish')).role = 'generic';
    });
    assert.equal(byId(await ctl.takeSnapshot(1), 'publish'), undefined);
  });
});

test('observation lists rowheader and cell rows, pressed states, escaped names, pre indentation and duplicate hrefs, and skips clipped or transparent text', async () => {
  await withController(async ({ page, ctl }) => {
    await page.setContent(`<div role="rowheader" aria-expanded="false" tabindex="-1">Folder</div>
<div role="cell" aria-selected="true" tabindex="-1">Cell</div>
<button aria-pressed="false">Bold</button>
<button aria-pressed="mixed">Underline</button>
<button>Say "hello" now</button>
<input aria-label="Quote" value='He said "no"'>
<pre>def f():
    return 1</pre>
<a href="/item/0">Read more</a>
<a href="/item/1">Read more</a>
<p style="opacity:0">OPACITY_ZERO_TEXT</p>
<div style="position:absolute;clip:rect(0,0,0,0)">HIDDEN_WORD_RECT</div>
<div style="clip-path:inset(50%)">HIDDEN_WORD_INSET</div>
<div style="clip-path:inset(100%)"><button>Clipped</button></div>
<p style="clip:rect(0,0,0,0)">VISIBLE_STATIC_CLIP</p>
<button style="clip-path:inset(100%)">Self clipped</button>
<p>VISIBLE_MARKER</p>`);
    const snapshot = await ctl.takeSnapshot(1);
    const lines = formatObservationLines(snapshot.interactiveElements);
    assert.match(lines, /rowheader "Folder" collapsed/);
    assert.match(lines, /cell "Cell" selected/);
    assert.match(lines, /button "Bold" pressed=false/);
    assert.match(lines, /button "Underline" pressed=mixed/);
    assert.match(lines, /button "Say \\"hello\\" now"/);
    assert.match(lines, /textbox "Quote" value="He said \\"no\\""/);
    assert.match(lines, /link "Read more" href="\/item\/0"/);
    assert.match(lines, /link "Read more" href="\/item\/1"/);
    assert.match(lines, /button "Clipped" \(clipped\)/);
    assert.match(snapshot.visibleText, /def f\(\):\n    return 1/);
    assert.match(snapshot.visibleText, /VISIBLE_MARKER/);
    assert.match(snapshot.visibleText, /VISIBLE_STATIC_CLIP/);
    assert.match(lines, /button "Self clipped" \(clipped\)/);
    assert.doesNotMatch(snapshot.visibleText, /OPACITY_ZERO_TEXT/);
    assert.doesNotMatch(snapshot.visibleText, /HIDDEN_WORD_RECT|HIDDEN_WORD_INSET|Clipped/);
  });
});
});
