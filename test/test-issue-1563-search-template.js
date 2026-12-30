import assert from 'node:assert/strict';
import os from 'node:os';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { buildFindSearchScript } from '../extension/agent/page-scripts/read.js';

const script = buildFindSearchScript();
const probe = 'probevalue';

function pageHtml(body) {
  return `<!doctype html><html><head><base href="https://cdn.example/shop/"></head><body>${body}</body></html>`;
}

async function findSearch(page) {
  return page.evaluate((source) => (0, eval)(source), script);
}

async function clickSubmit(page, selector) {
  await page.route('**/*', (route) => route.fulfill({
    status: 200,
    contentType: 'text/html',
    body: '<!doctype html><title>landed</title>',
  }));
  const pending = page.waitForRequest(() => true, { timeout: 5000 });
  await page.locator(selector).click();
  const request = await pending;
  await page.waitForURL((url) => url.protocol === 'https:');
  return { method: request.method(), requestUrl: request.url(), pageUrl: page.url() };
}

async function runWithLimit(tasks, limit) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    while (next < tasks.length) {
      const index = next++;
      await tasks[index]();
    }
  }));
}

async function withPage(browser, scenario) {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await scenario(page);
  } finally {
    await context.close();
  }
}

test('find_search advertises a GET template only when it matches a real submit', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const scenarios = [
      async (page) => {
        await page.setContent(pageHtml(`
          <form id="find" action="find?kept=1#section" method="get">
            <input type="search" name="q" data-agy-ref="3" aria-label="Search">
            <button type="submit">Search</button>
          </form>
        `));
        const simple = await findSearch(page);
        await page.locator('#find [name="q"]').fill(probe);
        const submitted = await clickSubmit(page, '#find button');
        assert.equal(simple.templateFrom, 'form');
        assert.equal(simple.fields[0].ref, 3);
        assert.equal(submitted.pageUrl, 'https://cdn.example/shop/find?q=probevalue#section');
        assert.equal(simple.template, submitted.requestUrl.replaceAll(probe, '{query}'));
        assert.equal(simple.template, 'https://cdn.example/shop/find?q={query}');
        assert.equal(submitted.requestUrl, 'https://cdn.example/shop/find?q=probevalue');
      },
      async (queried) => {
        await queried.setContent(pageHtml(`
          <form id="find" action="/search?category=books#results" method="get">
            <input type="search" name="q" data-agy-ref="4" aria-label="Search">
            <button type="submit">Search</button>
          </form>
        `));
        const replaced = await findSearch(queried);
        await queried.locator('#find [name="q"]').fill(probe);
        const replacedSubmit = await clickSubmit(queried, '#find button');
        assert.equal(replacedSubmit.pageUrl, 'https://cdn.example/search?q=probevalue#results');
        assert.equal(replaced.template, replacedSubmit.requestUrl.replaceAll(probe, '{query}'));
        assert.equal(replaced.template, 'https://cdn.example/search?q={query}');
        assert.doesNotMatch(replaced.template, /category=/);
      },
      async (extra) => {
        await extra.setContent(pageHtml(`
          <form id="find" action="find" method="get">
            <input type="hidden" name="category" value="books">
            <input type="search" name="q" data-agy-ref="7" aria-label="Search">
            <button type="submit">Search</button>
          </form>
        `));
        const categorized = await findSearch(extra);
        assert.equal(categorized.template, '');
        assert.equal(categorized.templateFrom, '');
        assert.equal(categorized.fields[0].ref, 7);
      },
      async (named) => {
        await named.setContent(pageHtml(`
          <form id="find" action="/search" method="get">
            <input type="search" name="q" data-agy-ref="12" aria-label="Search">
            <button type="submit" name="scope" value="books">Books</button>
          </form>
          <form id="override" action="/search" method="get">
            <input type="search" name="q" data-agy-ref="13" aria-label="Override">
            <button type="submit" formaction="/other" formmethod="post">Send</button>
          </form>
          <form id="image" action="/search" method="get">
            <input type="search" name="q" data-agy-ref="14" aria-label="Image">
            <input type="image" alt="Search">
          </form>
          <form id="linked" action="/search" method="get">
            <input type="search" name="q" data-agy-ref="15" aria-label="Linked">
          </form>
          <button type="submit" form="linked" name="scope" value="music">Music</button>
          <form id="outside-image" action="/search" method="get">
            <input type="search" name="q" data-agy-ref="19" aria-label="Outside image">
          </form>
          <input type="image" form="outside-image" alt="Search">
        `));
        const submitters = await findSearch(named);
        assert.equal(submitters.template, '');
        assert.equal(submitters.templateFrom, '');
        assert.deepEqual(submitters.fields.map((field) => field.ref), [12, 13, 14, 15, 19]);
        await named.locator('#find [name="q"]').fill(probe);
        const namedSubmit = await clickSubmit(named, '#find button');
        assert.equal(namedSubmit.pageUrl, 'https://cdn.example/search?q=probevalue&scope=books');
      },
      async (invalidButton) => {
        await invalidButton.setContent(pageHtml(`
          <form id="find" action="/search" method="get">
            <input type="search" name="q" data-agy-ref="20" aria-label="Invalid button type">
            <button type="foo" name="scope" value="books">Books</button>
          </form>
        `));
        const invalidButtonSearch = await findSearch(invalidButton);
        assert.equal(invalidButtonSearch.template, '');
        assert.equal(invalidButtonSearch.templateFrom, '');
        assert.equal(invalidButtonSearch.fields[0].ref, 20);
        await invalidButton.locator('#find [name="q"]').fill(probe);
        const invalidButtonSubmit = await clickSubmit(invalidButton, '#find button');
        assert.equal(invalidButtonSubmit.pageUrl, 'https://cdn.example/search?q=probevalue&scope=books');
      },
      async (plainInvalidButton) => {
        await plainInvalidButton.setContent(pageHtml(`
          <form id="find" action="/search" method="get">
            <input type="search" name="q" data-agy-ref="21" aria-label="Plain invalid button">
            <button type="foo">Search</button>
          </form>
        `));
        const plainInvalidSearch = await findSearch(plainInvalidButton);
        await plainInvalidButton.locator('#find [name="q"]').fill(probe);
        const plainInvalidSubmit = await clickSubmit(plainInvalidButton, '#find button');
        assert.equal(plainInvalidSearch.templateFrom, 'form');
        assert.equal(plainInvalidSearch.fields[0].ref, 21);
        assert.equal(plainInvalidSearch.template, plainInvalidSubmit.pageUrl.replaceAll(probe, '{query}'));
        assert.equal(plainInvalidSearch.template, 'https://cdn.example/search?q={query}');
      },
      async (imageButton) => {
        await imageButton.setContent(pageHtml(`
          <form id="find" action="/search" method="get">
            <input type="search" name="q" data-agy-ref="22" aria-label="Image button">
            <button type="image">Search</button>
          </form>
        `));
        const imageButtonSearch = await findSearch(imageButton);
        await imageButton.locator('#find [name="q"]').fill(probe);
        const imageButtonSubmit = await clickSubmit(imageButton, '#find button');
        assert.equal(imageButtonSearch.templateFrom, 'form');
        assert.equal(imageButtonSearch.fields[0].ref, 22);
        assert.equal(imageButtonSearch.template, imageButtonSubmit.pageUrl.replaceAll(probe, '{query}'));
        assert.equal(imageButtonSearch.template, 'https://cdn.example/search?q={query}');
      },
      async (direction) => {
        await direction.setContent(pageHtml(`
          <form id="find" action="/search" method="get">
            <input type="search" name="q" dirname="q.dir" data-agy-ref="23" aria-label="Direction search">
            <button type="submit">Search</button>
          </form>
        `));
        const directionSearch = await findSearch(direction);
        assert.equal(directionSearch.template, '');
        assert.equal(directionSearch.templateFrom, '');
        assert.equal(directionSearch.fields[0].ref, 23);
        await direction.locator('#find [name="q"]').fill(probe);
        const directionSubmit = await clickSubmit(direction, '#find button');
        assert.equal(directionSubmit.pageUrl, 'https://cdn.example/search?q=probevalue&q.dir=ltr');
      },
      async (blankDirection) => {
        await blankDirection.setContent(pageHtml(`
          <form id="find" action="/search" method="get">
            <input type="search" name="q" dirname="" data-agy-ref="24" aria-label="Blank direction">
            <button type="submit">Search</button>
          </form>
        `));
        const blankDirectionSearch = await findSearch(blankDirection);
        assert.equal(blankDirectionSearch.template, '');
        assert.equal(blankDirectionSearch.templateFrom, '');
        assert.equal(blankDirectionSearch.fields[0].ref, 24);
        await blankDirection.locator('#find [name="q"]').fill(probe);
        const blankDirectionSubmit = await clickSubmit(blankDirection, '#find button');
        assert.equal(blankDirectionSubmit.pageUrl, 'https://cdn.example/search?q=probevalue&=ltr');
      },
      async (customControl) => {
        await customControl.setContent(pageHtml(`
          <form id="find" action="/search" method="get">
            <my-filter name="category"></my-filter>
            <input type="search" name="q" data-agy-ref="25" aria-label="Custom control">
            <button type="submit">Search</button>
          </form>
          <script>
            customElements.define('my-filter', class extends HTMLElement {
              static formAssociated = true;
              constructor() {
                super();
                this.internals = this.attachInternals();
              }
              connectedCallback() {
                this.internals.setFormValue('books');
              }
            });
          </script>
        `));
        const customControlSearch = await findSearch(customControl);
        assert.equal(customControlSearch.template, '');
        assert.equal(customControlSearch.templateFrom, '');
        assert.equal(customControlSearch.fields[0].ref, 25);
        await customControl.locator('#find [name="q"]').fill(probe);
        const customControlSubmit = await clickSubmit(customControl, '#find button');
        assert.equal(customControlSubmit.pageUrl, 'https://cdn.example/search?category=books&q=probevalue');
      },
      async (secret) => {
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
      },
      async (dialog) => {
        await dialog.setContent(pageHtml(`
          <form id="dialog" action="/search" method="dialog">
            <input type="search" name="q" data-agy-ref="16" aria-label="Dialog search">
            <button type="submit">Search</button>
          </form>
        `));
        const dialogSearch = await findSearch(dialog);
        assert.equal(dialogSearch.template, '');
        assert.equal(dialogSearch.templateFrom, '');
        assert.equal(dialogSearch.fields[0].ref, 16);
        const dialogRequest = dialog.waitForRequest(() => true, { timeout: 500 }).then(() => true, () => false);
        await dialog.locator('#dialog button').click();
        assert.equal(await dialogRequest, false);
      },
      async (invalid) => {
        await invalid.setContent(pageHtml(`
          <form id="invalid" action="/search?category=books" method="foo">
            <input type="search" name="q" data-agy-ref="17" aria-label="Invalid method">
            <button type="submit">Search</button>
          </form>
        `));
        const invalidSearch = await findSearch(invalid);
        await invalid.locator('#invalid [name="q"]').fill(probe);
        const invalidSubmit = await clickSubmit(invalid, '#invalid button');
        assert.equal(invalidSearch.templateFrom, 'form');
        assert.equal(invalidSearch.template, invalidSubmit.pageUrl.replaceAll(probe, '{query}'));
        assert.equal(invalidSearch.template, 'https://cdn.example/search?q={query}');
      },
      async (disabled) => {
        await disabled.setContent(pageHtml(`
          <form id="disabled" action="/search" method="get">
            <input type="search" name="q" data-agy-ref="18" aria-label="Disabled submitter">
            <button type="submit" name="scope" value="books" disabled>Books</button>
            <button type="submit">Search</button>
          </form>
        `));
        const disabledSearch = await findSearch(disabled);
        await disabled.locator('#disabled [name="q"]').fill(probe);
        const disabledSubmit = await clickSubmit(disabled, '#disabled button:not([disabled])');
        assert.equal(disabledSearch.templateFrom, 'form');
        assert.equal(disabledSearch.template, disabledSubmit.pageUrl.replaceAll(probe, '{query}'));
        assert.equal(disabledSearch.template, 'https://cdn.example/search?q={query}');
      },
      async (clobbered) => {
        await clobbered.setContent(pageHtml(`
          <form id="clobbered" action="/search" method="get">
            <input type="search" name="q" data-agy-ref="19" aria-label="Clobbered elements">
            <input type="hidden" name="elements" value="books">
            <button type="submit">Search</button>
          </form>
        `));
        const clobberedSearch = await findSearch(clobbered);
        await clobbered.locator('#clobbered [name="q"]').fill(probe);
        const clobberedSubmit = await clickSubmit(clobbered, '#clobbered button');
        assert.equal(clobberedSearch.template, '');
        assert.equal(clobberedSearch.templateFrom, '');
        assert.equal(clobberedSearch.fields[0].ref, 19);
        assert.match(clobberedSubmit.pageUrl, /[?&]elements=books\b/);
      },
      async (reassigned) => {
        await reassigned.setContent(pageHtml(`
          <form id="outer" action="/outer" method="get">
            <input type="search" name="q" form="owner" data-agy-ref="26" aria-label="Reassigned search">
            <button type="submit">Outer</button>
          </form>
          <form id="owner" action="/owner" method="get">
            <input type="hidden" name="cat" value="books">
            <button type="submit">Owner</button>
          </form>
        `));
        const reassignedSearch = await findSearch(reassigned);
        assert.equal(reassignedSearch.template, '');
        assert.equal(reassignedSearch.templateFrom, '');
        assert.equal(reassignedSearch.fields[0].ref, 26);
        await reassigned.locator('#outer [name="q"]').fill(probe);
        const reassignedSubmit = await clickSubmit(reassigned, '#owner button');
        assert.equal(reassignedSubmit.pageUrl, 'https://cdn.example/owner?q=probevalue&cat=books');
      },
      async (missingForm) => {
        await missingForm.setContent(pageHtml(`
          <form id="outer" action="/outer" method="get">
            <input type="search" name="q" form="missing" data-agy-ref="27" aria-label="Missing form">
            <button type="submit">Outer</button>
          </form>
        `));
        const missingFormSearch = await findSearch(missingForm);
        assert.equal(missingFormSearch.template, '');
        assert.equal(missingFormSearch.templateFrom, '');
        assert.equal(missingFormSearch.fields[0].ref, 27);
        await missingForm.locator('#outer [name="q"]').fill(probe);
        const missingFormSubmit = await clickSubmit(missingForm, '#outer button');
        assert.doesNotMatch(missingFormSubmit.pageUrl, /[?&]q=/);
      },
      async (externalOwned) => {
        await externalOwned.setContent(pageHtml(`
          <input type="search" name="q" form="owner" data-agy-ref="28" aria-label="External owned">
          <form id="owner" action="/owner" method="get">
            <button type="submit">Owner</button>
          </form>
        `));
        const externalOwnedSearch = await findSearch(externalOwned);
        await externalOwned.locator('[name="q"]').fill(probe);
        const externalOwnedSubmit = await clickSubmit(externalOwned, '#owner button');
        assert.equal(externalOwnedSearch.templateFrom, 'form');
        assert.equal(externalOwnedSearch.fields[0].ref, 28);
        assert.equal(externalOwnedSearch.template, externalOwnedSubmit.pageUrl.replaceAll(probe, '{query}'));
        assert.equal(externalOwnedSearch.template, 'https://cdn.example/owner?q={query}');
      },
      async (unchecked) => {
        await unchecked.setContent(pageHtml(`
          <form id="unchecked" action="/search" method="get">
            <input type="search" name="q" data-agy-ref="29" aria-label="Unchecked controls">
            <input type="checkbox" name="in_stock" value="1">
            <input type="radio" name="sort" value="asc">
            <button type="submit">Search</button>
          </form>
        `));
        const uncheckedSearch = await findSearch(unchecked);
        await unchecked.locator('#unchecked [name="q"]').fill(probe);
        const uncheckedSubmit = await clickSubmit(unchecked, '#unchecked button');
        assert.equal(uncheckedSearch.templateFrom, 'form');
        assert.equal(uncheckedSearch.fields[0].ref, 29);
        assert.equal(uncheckedSearch.template, uncheckedSubmit.pageUrl.replaceAll(probe, '{query}'));
        assert.equal(uncheckedSearch.template, 'https://cdn.example/search?q={query}');
      },
      async (checkedBox) => {
        await checkedBox.setContent(pageHtml(`
          <form id="checked-box" action="/search" method="get">
            <input type="search" name="q" data-agy-ref="30" aria-label="Checked checkbox">
            <input type="checkbox" name="in_stock" value="1" checked>
            <button type="submit">Search</button>
          </form>
        `));
        const checkedBoxSearch = await findSearch(checkedBox);
        assert.equal(checkedBoxSearch.template, '');
        assert.equal(checkedBoxSearch.templateFrom, '');
        assert.equal(checkedBoxSearch.fields[0].ref, 30);
        await checkedBox.locator('#checked-box [name="q"]').fill(probe);
        const checkedBoxSubmit = await clickSubmit(checkedBox, '#checked-box button');
        assert.equal(checkedBoxSubmit.pageUrl, 'https://cdn.example/search?q=probevalue&in_stock=1');
      },
      async (checkedRadio) => {
        await checkedRadio.setContent(pageHtml(`
          <form id="checked-radio" action="/search" method="get">
            <input type="search" name="q" data-agy-ref="31" aria-label="Checked radio">
            <input type="radio" name="sort" value="asc" checked>
            <button type="submit">Search</button>
          </form>
        `));
        const checkedRadioSearch = await findSearch(checkedRadio);
        assert.equal(checkedRadioSearch.template, '');
        assert.equal(checkedRadioSearch.templateFrom, '');
        assert.equal(checkedRadioSearch.fields[0].ref, 31);
        await checkedRadio.locator('#checked-radio [name="q"]').fill(probe);
        const checkedRadioSubmit = await clickSubmit(checkedRadio, '#checked-radio button');
        assert.equal(checkedRadioSubmit.pageUrl, 'https://cdn.example/search?q=probevalue&sort=asc');
      },
      async (scriptAction) => {
        await scriptAction.setContent(pageHtml(`
          <form id="script" action="javascript:void(0)" method="get">
            <input type="search" name="q" data-agy-ref="32" aria-label="Script action">
            <button type="submit">Search</button>
          </form>
        `));
        const scriptActionSearch = await findSearch(scriptAction);
        assert.equal(scriptActionSearch.template, '');
        assert.equal(scriptActionSearch.templateFrom, '');
        assert.equal(scriptActionSearch.fields[0].ref, 32);
      },
      async (open) => {
        await open.setContent(`<!doctype html><input type="search" data-agy-ref="11" aria-label="상품 검색">`);
        const opened = await findSearch(open);
        assert.equal(opened.fields.length, 1);
        assert.equal(opened.fields[0].ref, 11);
        assert.equal(opened.fields[0].label, '상품 검색');
        assert.equal(opened.toggles.length, 0);
      },
    ];
    await runWithLimit(
      scenarios.map((scenario) => () => withPage(browser, scenario)),
      Math.min(6, Math.max(2, os.availableParallelism())),
    );
  } finally {
    await browser.close();
  }
});

test('find_search omits hidden links and strips raw URL queries and fragments', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    await withPage(browser, async (page) => {
      await page.route('https://example.test/**', (route) => route.fulfill({
        contentType: 'text/html',
        body: pageHtml(`
          <a hidden href="/search" data-agy-ref="1">Hidden Search</a>
          <a style="visibility: hidden" href="/search" data-agy-ref="2">Invisible Search</a>
          <div style="opacity: 0">
            <a href="/search" data-agy-ref="3">Transparent Search</a>
          </div>
          <a href="search?token=private-link#results" data-agy-ref="4">Search Catalog</a>
          <a href="https://example.test/search?category=private-category" data-agy-ref="5">Search Books</a>
          <a href="/search#results?tab=books" data-agy-ref="6">Search Results</a>
        `),
      }));
      await page.goto('https://example.test/find?q=private-query&q=another&token=private-token&sort=recent#results');

      const result = await findSearch(page);
      assert.deepEqual(result.links, [
        { ref: 4, text: 'Search Catalog', href: 'search' },
        { ref: 5, text: 'Search Books', href: 'https://example.test/search' },
        { ref: 6, text: 'Search Results', href: '/search' },
      ]);
      assert.equal(result.templateFrom, 'address');
      assert.equal(result.template, 'https://example.test/find?q={query}');
    });
  } finally {
    await browser.close();
  }
});
