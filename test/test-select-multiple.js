import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { CdpController } from '../extension/agent/cdp/cdp-controller.js';
import { extractAndValidateAction } from '../bridge/backends/agy-client.js';
import { createSecretVault } from '../extension/settings/secret-values.js';

test('form_input replaces multiple selections atomically and reports every selected value', async () => {
  const browser = await chromium.launch({ headless: true });
  const previousChrome = globalThis.chrome;
  const runtime = { lastError: undefined };
  let ctl;
  try {
    const page = await browser.newPage();
    const session = await page.context().newCDPSession(page);
    globalThis.chrome = {
      runtime,
      debugger: {
        attach: async () => {},
        detach: async () => {},
        sendCommand(target, method, params, callback) {
          session.send(method, params).then(callback, (error) => {
            runtime.lastError = { message: error.message };
            try { callback(); } finally { runtime.lastError = undefined; }
          });
        },
      },
    };
    ctl = new CdpController();
    await ctl.beginSession(1);
    await page.setContent(`<select id="choices" multiple>
      <option value="a" selected>A</option><option value="b">B</option><option value="c" selected>C</option>
      <option value="d" disabled>D</option><optgroup disabled><option value="e">E</option></optgroup>
      <option value="local">express</option><option value="express">Express delivery</option>
      <option value="north">Pickup</option><option value="south" label="Pickup">South depot</option>
      <option value="courier">Courier A</option><option value="courier">Courier B</option>
      <option value="paused" disabled>Paused</option><option value="active">paused</option>
      <option value="counter">Counter pickup</option>
      <option value="depot" label="South depot">Counter pickup</option>
      <option value="locker" label="Locker desk">Locker text</option>
    </select><select id="single"><option value="a">A</option><option value="b">B</option></select>
    <label for="cards">Card number</label>
    <select id="cards" autocomplete="cc-number">
      <option value="4111111111111111">Visa</option>
      <option value="5500000000000004">Visa</option>
      <option value="4000000000000002" disabled>Hidden</option>
    </select>
    <label for="saved-cards">Card number</label>
    <select id="saved-cards" autocomplete="cc-number">
      <option value="4111111111111111">Primary</option>
      <option value="4111111111111111">Backup</option>
    </select>
    <label for="sensitive-single">Card number</label>
    <select id="sensitive-single" autocomplete="cc-number">
      <option value="4242424242424242">Personal</option>
      <option value="sk_live_abc">Corporate</option>
    </select>
    <label for="sensitive-multi">Saved card numbers</label>
    <select id="sensitive-multi" autocomplete="cc-number" multiple>
      <option value="4242424242424242">Personal</option>
      <option value="sk_live_abc">Corporate</option>
      <option value="5500000000000004">Travel</option>
    </select>
    <select id="tokens">
      <option value="4111111111111111">Token</option>
      <option value="5500000000000004">Token</option>
      <option value="4242424242424242">Primary token</option>
    </select>
    <select id="printed">
      <option value="a">4111111111111111</option>
      <option value="b">4111111111111111</option>
    </select>
    <input id="input" value="keep"><textarea id="textarea">keep</textarea><div id="editor" contenteditable="true">keep</div>
    <script>window.events = []; document.querySelector('#choices').addEventListener('input', () => events.push('input'));
    document.querySelector('#choices').addEventListener('change', () => events.push('change'));</script>`);
    const snapshot = await ctl.takeSnapshot(1, { vision: false });
    const ref = snapshot.interactiveElements.find((item) => item.id === 'choices').ref;
    const selected = () => page.locator('#choices').evaluate((el) => Array.from(el.selectedOptions, (item) => item.value));
    const apply = (option) => {
      const action = extractAndValidateAction({ action: 'form_input', ref, option });
      return ctl.formInput(1, action);
    };
    for (const [option, reason] of [[['B', 'missing'], 'option_not_found'], [['B', 'D'], 'option_disabled'], [['B', 'E'], 'option_disabled']]) {
      assert.equal((await apply(option)).reason, reason);
      assert.deepEqual(await selected(), ['a', 'c']);
      assert.deepEqual(await page.evaluate(() => window.events), []);
    }
    for (const [input, candidates] of [
      ['Pickup', [{ label: 'Pickup', value: 'north' }, { label: 'Pickup', value: 'south' }]],
      ['courier', [{ label: 'Courier A', value: 'courier' }, { label: 'Courier B', value: 'courier' }]],
    ]) {
      assert.deepEqual(await apply(['B', input]), { ok: false, reason: 'option_ambiguous', detail: { input, candidates } });
      assert.deepEqual(await selected(), ['a', 'c']);
      assert.deepEqual(await page.evaluate(() => window.events), []);
    }
    assert.deepEqual(await apply('paused'), {
      ok: false, reason: 'option_disabled', detail: { input: 'paused', value: 'paused' },
    });
    assert.deepEqual(await selected(), ['a', 'c']);
    assert.deepEqual(await page.evaluate(() => window.events), []);
    assert.deepEqual(await apply(['B', 'a', 'B']), { ok: true, detail: 'values=["a","b"]' });
    assert.deepEqual(await selected(), ['a', 'b']);
    assert.deepEqual(await page.evaluate(() => window.events), ['input', 'change']);
    assert.deepEqual(await apply('C'), { ok: true, detail: 'values=["c"]' });
    assert.deepEqual(await selected(), ['c']);
    assert.deepEqual(await apply([]), { ok: true, detail: 'values=[]' });
    assert.deepEqual(await selected(), []);
    assert.deepEqual(await apply('express'), { ok: true, detail: 'values=["express"]' });
    assert.deepEqual(await selected(), ['express']);
    assert.deepEqual(await apply('Counter pickup'), { ok: true, detail: 'values=["counter"]' });
    assert.deepEqual(await selected(), ['counter']);
    assert.deepEqual(await apply('South depot'), { ok: true, detail: 'values=["depot"]' });
    assert.deepEqual(await selected(), ['depot']);
    assert.deepEqual(await apply('Locker text'), { ok: true, detail: 'values=["locker"]' });
    assert.deepEqual(await selected(), ['locker']);
    const cardsRef = snapshot.interactiveElements.find((item) => item.id === 'cards').ref;
    const tokensRef = snapshot.interactiveElements.find((item) => item.id === 'tokens').ref;
    const printedRef = snapshot.interactiveElements.find((item) => item.id === 'printed').ref;
    const savedCardsRef = snapshot.interactiveElements.find((item) => item.id === 'saved-cards').ref;
    const filled = (length) => `(filled, ${length} chars)`;
    assert.deepEqual(await ctl.formInput(1, { ref: cardsRef, option: 'Visa' }), {
      ok: false,
      reason: 'option_ambiguous',
      detail: {
        input: filled(4),
        candidates: [
          { label: filled(4), value: filled(16) },
          { label: filled(4), value: filled(16) },
        ],
      },
    });
    assert.deepEqual(await ctl.formInput(1, { ref: cardsRef, option: 'vis' }), {
      ok: false,
      reason: 'option_not_found',
      detail: {
        input: filled(3),
        candidates: [
          { label: filled(4), value: filled(16) },
          { label: filled(4), value: filled(16) },
        ],
      },
    });
    assert.deepEqual(await ctl.formInput(1, { ref: cardsRef, option: 'Hidden' }), {
      ok: false,
      reason: 'option_disabled',
      detail: { input: filled(6), value: filled(16) },
    });
    assert.deepEqual(await ctl.formInput(1, { ref: cardsRef, option: '4000000000000002' }), {
      ok: false,
      reason: 'option_disabled',
      detail: { input: filled(16), value: filled(16) },
    });
    assert.deepEqual(await ctl.formInput(1, { ref: cardsRef, option: '9999999999999999' }), {
      ok: false,
      reason: 'option_not_found',
      detail: { input: filled(16), candidates: [] },
    });
    assert.deepEqual(await ctl.formInput(1, { ref: savedCardsRef, option: '4111111111111111' }), {
      ok: false,
      reason: 'option_ambiguous',
      detail: {
        input: filled(16),
        candidates: [
          { label: filled(7), value: filled(16) },
          { label: filled(6), value: filled(16) },
        ],
      },
    });
    assert.deepEqual(await ctl.formInput(1, { ref: tokensRef, option: 'Token' }), {
      ok: false,
      reason: 'option_ambiguous',
      detail: {
        input: 'Token',
        candidates: [
          { label: 'Token', value: filled(16) },
          { label: 'Token', value: filled(16) },
        ],
      },
    });
    assert.deepEqual(await ctl.formInput(1, { ref: printedRef, option: '4111111111111111' }), {
      ok: false,
      reason: 'option_ambiguous',
      detail: {
        input: '4111111111111111',
        candidates: [
          { label: filled(16), value: 'a' },
          { label: filled(16), value: 'b' },
        ],
      },
    });
    const sensitiveSingleRef = snapshot.interactiveElements.find((item) => item.id === 'sensitive-single').ref;
    const sensitiveMultiRef = snapshot.interactiveElements.find((item) => item.id === 'sensitive-multi').ref;
    assert.deepEqual(await ctl.formInput(1, { ref: sensitiveSingleRef, option: 'Corporate' }), {
      ok: true,
      detail: `value=${filled(11)}`,
    });
    assert.equal(await page.locator('#sensitive-single').inputValue(), 'sk_live_abc');
    assert.deepEqual(await ctl.formInput(1, { ref: sensitiveSingleRef, option: 'Personal' }), {
      ok: true,
      detail: `value=${filled(16)}`,
    });
    assert.equal(await page.locator('#sensitive-single').inputValue(), '4242424242424242');
    assert.deepEqual(await ctl.formInput(1, { ref: sensitiveMultiRef, option: ['Corporate', 'Travel'] }), {
      ok: true,
      detail: `values=${JSON.stringify([filled(11), filled(16)])}`,
    });
    assert.deepEqual(
      await page.locator('#sensitive-multi').evaluate((el) => Array.from(el.selectedOptions, (item) => item.value)),
      ['sk_live_abc', '5500000000000004'],
    );
    assert.deepEqual(await ctl.formInput(1, { ref: tokensRef, option: 'Primary token' }), {
      ok: true,
      detail: `value=${filled(16)}`,
    });
    assert.equal(await page.locator('#tokens').inputValue(), '4242424242424242');
    const afterSnapshot = await ctl.takeSnapshot(1, { vision: false });
    const afterText = JSON.stringify(afterSnapshot);
    assert.equal(afterText.includes('sk_live_abc'), false);
    assert.equal(afterText.includes('4242424242424242'), false);
    assert.equal(afterText.includes('5500000000000004'), false);
    const singleRef = snapshot.interactiveElements.find((item) => item.id === 'single').ref;
    for (const option of [[], ['A', 'B']]) {
      assert.equal((await ctl.formInput(1, { ref: singleRef, option })).reason, 'needs_multiple');
      assert.equal(await page.locator('#single').inputValue(), 'a');
    }
    assert.deepEqual(await ctl.formInput(1, { ref: singleRef, option: ['B'] }), { ok: true, detail: 'value=b' });
    await page.locator('#single').evaluate((el) => el.add(new Option('Placeholder', '')));
    assert.deepEqual(await ctl.formInput(1, { ref: singleRef, option: '' }), { ok: true, detail: 'value=' });
    assert.deepEqual(await ctl.formInput(1, { ref: singleRef, option: '', text: 'B' }), { ok: true, detail: 'value=' });
    assert.equal(await page.locator('#single').inputValue(), '');
    assert.deepEqual(await ctl.formInput(1, { ref: singleRef, text: 'B' }), { ok: true, detail: 'value=b' });
    for (const id of ['input', 'textarea', 'editor']) {
      const textRef = snapshot.interactiveElements.find((item) => item.id === id).ref;
      const value = () => page.locator(`#${id}`).evaluate((el) => el.isContentEditable ? el.textContent : el.value);
      for (const option of ['', ' ', 'B', [], ['B']]) {
        const action = extractAndValidateAction({ action: 'form_input', ref: textRef, option });
        assert.deepEqual(await ctl.formInput(1, action), { ok: false, reason: 'needs_text' });
        assert.equal(await value(), 'keep');
      }
      assert.equal((await ctl.formInput(1, { ref: textRef, text: '' })).ok, true);
      assert.equal(await value(), '');
    }
    for (const option of [42, ['A', 42], null]) {
      assert.throws(() => extractAndValidateAction({ action: 'form_input', ref, option }));
    }
  } finally {
    await ctl?.endSession();
    globalThis.chrome = previousChrome;
    await browser.close();
  }
});

test('option arrays resolve secret references only on allowed domains', async () => {
  const ctl = new CdpController();
  ctl.secretVault = createSecretVault([{ name: 'choice', value: 'private-value', domains: ['allowed.example'] }]);
  const scoped = { target: {}, contextId: 1 };
  ctl.evaluate = async () => 'https://allowed.example/';
  assert.deepEqual(await ctl.resolveSecretInput(scoped, { option: ['public', '{{secret:choice}}'] }), { option: ['public', 'private-value'] });
  ctl.evaluate = async () => 'https://blocked.example/';
  await assert.rejects(ctl.resolveSecretInput(scoped, { option: ['{{secret:choice}}'] }), /secret_domain_not_allowed/);
});
