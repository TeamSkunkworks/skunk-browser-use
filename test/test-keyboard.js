import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { chromium } from 'playwright';
import { dispatchKeyPress, keyDescriptor } from '../extension/agent/cdp/cdp-controller.js';

let browser;
before(async () => {
  browser = await chromium.launch({ headless: true });
});
after(async () => {
  await browser?.close();
});

async function withPage(scenario) {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await scenario(page);
  } finally {
    await context.close();
  }
}

describe('keyboard', { concurrency: true }, () => {
test('Shift changes shortcut keys without enabling text input', () => {
  for (let shortcut = 0; shortcut < 8; shortcut++) {
    for (const [raw, shifted, code, vk] of [
      ['a', 'A', 'KeyA', 65],
      ['A', 'A', 'KeyA', 65],
      ['1', '!', 'Digit1', 49],
      ['0', ')', 'Digit0', 48],
      [';', ':', 'Semicolon', 186],
      [':', ':', 'Semicolon', 186],
      ['=', '+', 'Equal', 187],
      ['+', '+', 'Equal', 187],
      [',', '<', 'Comma', 188],
      ['-', '_', 'Minus', 189],
      ['.', '>', 'Period', 190],
      ['/', '?', 'Slash', 191],
      ['`', '~', 'Backquote', 192],
      ['[', '{', 'BracketLeft', 219],
      ['\\', '|', 'Backslash', 220],
      [']', '}', 'BracketRight', 221],
      ["'", '"', 'Quote', 222],
    ]) {
      assert.deepEqual(keyDescriptor(raw, shortcut | 8), {
        key: shifted, code, windowsVirtualKeyCode: vk, text: shortcut ? undefined : shifted,
      });
      assert.deepEqual(keyDescriptor(raw, shortcut), {
        key: raw, code, windowsVirtualKeyCode: vk, text: shortcut ? undefined : raw,
      });
    }
    assert.deepEqual(keyDescriptor('Tab', shortcut | 8), {
      key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, text: undefined,
    });
  }
});

test('Chromium receives shifted shortcut e.key without inserting text', async () => {
  await withPage(async (page) => {
    await page.setContent('<input id="editor">');
    await page.evaluate(() => {
      window.keyEvents = [];
      document.addEventListener('keydown', (event) => {
        window.keyEvents.push({
          key: event.key, code: event.code,
          alt: event.altKey, ctrl: event.ctrlKey, meta: event.metaKey, shift: event.shiftKey,
        });
      });
    });
    const session = await page.context().newCDPSession(page);
    for (const shortcut of [0, 1, 2, 4, 7]) {
      for (const [raw, expectedKey, code] of [
        ['a', 'A', 'KeyA'],
        ['A', 'A', 'KeyA'],
        ['1', '!', 'Digit1'],
        [';', ':', 'Semicolon'],
        ['/', '?', 'Slash'],
      ]) {
        await page.locator('#editor').fill('');
        await page.evaluate(() => { window.keyEvents = []; });
        const dispatched = [];
        await dispatchKeyPress(async (params) => {
          dispatched.push(params);
          await session.send('Input.dispatchKeyEvent', params);
        }, raw, shortcut | 8);
        assert.deepEqual(await page.evaluate(() => window.keyEvents), [{
          key: expectedKey, code,
          alt: Boolean(shortcut & 1), ctrl: Boolean(shortcut & 2), meta: Boolean(shortcut & 4), shift: true,
        }]);
        assert.equal(dispatched[0].type, shortcut ? 'rawKeyDown' : 'keyDown');
        assert.equal(Object.hasOwn(dispatched[0], 'text'), !shortcut);
        assert.equal(await page.locator('#editor').inputValue(), shortcut ? '' : expectedKey);
      }
    }
  });
});

test('Chromium receives punctuation code and keyCode for Ctrl shortcuts', async () => {
  await withPage(async (page) => {
    await page.setContent('<input id="editor">');
    await page.evaluate(() => {
      window.keyEvents = [];
      document.addEventListener('keydown', (event) => {
        window.keyEvents.push({
          key: event.key,
          code: event.code,
          keyCode: event.keyCode,
          ctrl: event.ctrlKey,
          shift: event.shiftKey,
        });
      });
    });
    const session = await page.context().newCDPSession(page);
    for (const [raw, expectedKey, code, keyCode] of [
      ['-', '-', 'Minus', 189],
      ['=', '=', 'Equal', 187],
      ['+', '+', 'Equal', 187],
      [';', ';', 'Semicolon', 186],
      ['/', '/', 'Slash', 191],
    ]) {
      await page.locator('#editor').fill('');
      await page.evaluate(() => { window.keyEvents = []; });
      await dispatchKeyPress(async (params) => {
        await session.send('Input.dispatchKeyEvent', params);
      }, raw, 2);
      assert.deepEqual(await page.evaluate(() => window.keyEvents), [{
        key: expectedKey,
        code,
        keyCode,
        ctrl: true,
        shift: false,
      }]);
      assert.equal(await page.locator('#editor').inputValue(), '');
    }
  });
});
});
