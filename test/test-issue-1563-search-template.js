import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { buildFindSearchScript } from '../extension/agent/page-scripts/read.js';

const script = buildFindSearchScript();

function pageHtml(body) {
  return `<!doctype html><html><head><base href="https://cdn.example/shop/"></head><body>${body}</body></html>`;
}

async function findSearch(page) {
  return page.evaluate((source) => (0, eval)(source), script);
}

test('find_search advertises a GET template only when it matches a real submit', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(pageHtml(`
      <form id="find" action="find" method="get">
        <input type="search" name="q" data-agy-ref="3" aria-label="Search">
      </form>
    `));
    const simple = await findSearch(page);
    const probe = 'probevalue';
    await page.locator('#find [name="q"]').fill(probe);
    const pending = page.waitForRequest((request) => request.method() === 'GET' && request.url().includes(probe));
    await page.locator('#find').evaluate((form) => form.submit());
    const submitted = (await pending).url();
    assert.equal(simple.templateFrom, 'form');
    assert.equal(simple.fields[0].ref, 3);
    assert.equal(simple.template, submitted.replaceAll(probe, '{query}'));
    assert.match(simple.template, /^https:\/\/cdn\.example\/shop\/find\?q=\{query\}$/);

    const extra = await browser.newPage();
    await extra.setContent(pageHtml(`
      <form id="find" action="find" method="get">
        <input type="hidden" name="category" value="books">
        <input type="search" name="q" data-agy-ref="7" aria-label="Search">
      </form>
    `));
    const categorized = await findSearch(extra);
    assert.equal(categorized.template, '');
    assert.equal(categorized.templateFrom, '');
    assert.equal(categorized.fields[0].ref, 7);

    const secret = await browser.newPage();
    await secret.setContent(pageHtml(`
      <form id="password" action="find" method="get">
        <input type="password" name="secret" value="hidden">
        <input type="search" name="q" data-agy-ref="8" aria-label="Search">
      </form>
      <form id="file" action="find" method="get">
        <input type="file" name="attachment">
        <input type="search" name="q" data-agy-ref="9" aria-label="Search files">
      </form>
    `));
    const unsafe = await findSearch(secret);
    assert.equal(unsafe.template, '');
    assert.equal(unsafe.templateFrom, '');
    assert.deepEqual(unsafe.fields.map((field) => field.ref), [8, 9]);

    const open = await browser.newPage();
    await open.setContent(`<!doctype html><input type="search" data-agy-ref="11" aria-label="상품 검색">`);
    const opened = await findSearch(open);
    assert.equal(opened.fields.length, 1);
    assert.equal(opened.fields[0].ref, 11);
    assert.equal(opened.fields[0].label, '상품 검색');
    assert.equal(opened.toggles.length, 0);
  } finally {
    await browser.close();
  }
});
