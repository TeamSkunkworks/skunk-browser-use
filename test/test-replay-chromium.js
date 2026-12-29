import assert from 'node:assert/strict';
import os from 'node:os';
import { after, describe, test } from 'node:test';
import { CdpController } from '../extension/agent/cdp/cdp-controller.js';
import { buildReplayScript, replayGuard, replayIdentity, resolveReplayAction } from '../extension/agent/replay.js';
import { replayStep, replayTarget } from './replay-fixtures.js';

let sharedBrowserPromise;

async function getSharedBrowser() {
  if (!sharedBrowserPromise) {
    sharedBrowserPromise = import('playwright')
      .then(({ chromium }) => chromium.launch({ headless: true }))
      .catch((err) => {
        sharedBrowserPromise = null;
        throw err;
      });
  }
  return sharedBrowserPromise;
}

after(async () => {
  const pending = sharedBrowserPromise;
  sharedBrowserPromise = null;
  if (!pending) return;
  const browser = await pending.catch(() => null);
  if (browser) await browser.close().catch(() => {});
});

async function withBrowserPage(run) {
  const browser = await getSharedBrowser();
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await run(page);
  } finally {
    await context.close();
  }
}

function clickPage(body) {
  return `<!doctype html><html><body>${body}<script>
    for (const button of document.querySelectorAll('button')) {
      button.addEventListener('click', () => { button.dataset.clicked = '1'; });
    }
  </script></body></html>`;
}

async function withOrdersPage(body, run) {
  await withBrowserPage(async (page) => {
    page.setDefaultTimeout(10000);
    await page.route('https://example.com/orders', (route) => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: clickPage(body),
    }));
    await run(page);
  });
}

async function clickedButtonIds(page) {
  return page.locator('button').evaluateAll((buttons) => buttons.filter((button) => button.dataset.clicked === '1').map((button) => button.id));
}

function replayScript(context) {
  return buildReplayScript({
    version: 2,
    steps: [replayStep({ action: 'click' }, replayTarget('button', '상세 보기', context))],
  });
}

async function loadReplay(script) {
  return import(`data:text/javascript;base64,${Buffer.from(script).toString('base64')}`);
}

describe('playwright replay script execution', { concurrency: os.availableParallelism() >= 4 ? 2 : 1 }, () => {
test('buildReplayScript clicks only the recorded row when names repeat', async () => {
  const recorded = '주문 1001';
  const script = buildReplayScript({
    version: 2,
    steps: [replayStep({ action: 'click' }, replayTarget('button', '상세 보기', { kind: 'in', text: recorded, tail: '상세' }))],
  });
  assert.ok(script.includes('exact: true'));
  assert.ok(script.includes('주문\\\\s*1001'));
  assert.ok(script.includes('상세'));
  assert.equal(script.includes("import { test } from '@playwright/test';"), false);
  assert.equal(script.includes("test('replay'"), false);

  await withBrowserPage(async (page) => {
    await page.route('https://example.com/orders', (route) => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: `<table>
        <tr data-row="1002"><td>주문 1002</td><td><button type="button">상세 보기</button></td></tr>
        <tr data-row="1001"><td>주문 1001</td><td><button type="button">상세 보기</button></td></tr>
      </table>
      <script>
        for (const button of document.querySelectorAll('button')) {
          button.addEventListener('click', () => { button.dataset.clicked = '1'; });
        }
      </script>`,
    }));
    const { replayActions } = await import(`data:text/javascript;base64,${Buffer.from(script).toString('base64')}`);
    await replayActions(page);
    const clicked = await page.locator('tr').evaluateAll((rows) => rows.filter((row) => row.querySelector('button')?.dataset.clicked === '1').map((row) => row.dataset.row));
    assert.deepEqual(clicked, ['1001']);
  });
});

test('buildReplayScript matches an unscoped name exactly', async () => {
  const script = buildReplayScript({
    version: 2,
    steps: [replayStep({ action: 'click' }, replayTarget('button', '상세 보기', null))],
  });
  assert.match(script, /getByRole\("button", \{ name: "상세 보기", exact: true \}\)/);
  const { replayActions } = await import(`data:text/javascript;base64,${Buffer.from(script).toString('base64')}`);

  await Promise.all([
    withOrdersPage(`
      <button id="long" type="button">상세 보기 전체</button>
      <button id="exact" type="button">상세 보기</button>
    `, async (page) => {
      await replayActions(page);
      assert.deepEqual(await clickedButtonIds(page), ['exact']);
    }),
    withOrdersPage('<button id="long" type="button">상세 보기 전체</button>', async (page) => {
      await assert.rejects(replayActions(page), /상세 보기/);
      assert.deepEqual(await clickedButtonIds(page), []);
    }),
  ]);
});

test('buildReplayScript scopes a group by accessible name', async () => {
  const body = `
    <div role="group" aria-label="결제 수단"><button id="aria-btn" type="button">선택</button></div>
    <div role="group"><span>결제 수단</span><button id="text-btn" type="button">선택</button></div>
    <details open aria-label="결제 수단"><summary>결제 수단</summary><button id="details-btn" type="button">선택</button></details>
    <span id="ship-label">배송 옵션</span>
    <div role="group" aria-labelledby="ship-label"><button id="by-btn" type="button">적용</button></div>
    <div role="group"><span>배송 옵션</span><button id="by-decoy-btn" type="button">적용</button></div>
    <fieldset><legend>수령 방법</legend><button id="fs-btn" type="button">변경</button></fieldset>
    <div role="group"><span>수령 방법</span><button id="fs-decoy-btn" type="button">변경</button></div>
    <div role="radiogroup" aria-label="알림"><button id="radio-btn" type="button">켜기</button></div>
    <div role="group"><span>알림</span><button id="radio-decoy-btn" type="button">켜기</button></div>
  `;
  const cases = [
    ['결제 수단', '선택', 'aria-btn'],
    ['배송 옵션', '적용', 'by-btn'],
    ['수령 방법', '변경', 'fs-btn'],
    ['알림', '켜기', 'radio-btn'],
  ];
  await Promise.all(cases.map(async ([group, name, id]) => {
    const script = buildReplayScript({
      version: 2,
      steps: [replayStep({ action: 'click' }, replayTarget('button', name, { kind: 'group', text: group }))],
    });
    assert.ok(script.includes(`getByRole('group', { name: ${JSON.stringify(group)}, exact: true })`));
    assert.ok(script.includes(`getByRole('radiogroup', { name: ${JSON.stringify(group)}, exact: true })`));
    assert.equal(script.includes('hasText'), false);
    const { replayActions } = await import(`data:text/javascript;base64,${Buffer.from(script).toString('base64')}`);
    await withOrdersPage(body, async (page) => {
      await replayActions(page);
      assert.deepEqual(await clickedButtonIds(page), [id]);
    });
  }));
});

test('buildReplayScript appends at the end like the agent and preserves replacement', async () => {
  const cases = [
    { id: 'line-caret', field: '<input value="first last">', selection: [3, 3], text: ' tail', expected: 'first last tail', pressEnter: true },
    { id: 'line-selection', field: '<input value="first last">', selection: [2, 5], text: ' tail', expected: 'first last tail' },
    { id: 'area-caret', field: '<textarea>first line\nlast line</textarea>', selection: [3, 3], text: '\nnew line', expected: 'first line\nlast line\nnew line' },
    { id: 'area-selection', field: '<textarea>first line\nlast line</textarea>', selection: [2, 5], text: '\nnew line', expected: 'first line\nlast line\nnew line' },
    { id: 'replacement', field: '<input value="first last">', selection: [2, 5], text: 'new value', expected: 'new value', append: false },
    { id: 'email', field: '<input type="email" value="user">', text: '@example.com', expected: 'user@example.com' },
    { id: 'number', field: '<input type="number" value="12">', role: 'spinbutton', text: '34', expected: '1234' },
    { id: 'range', field: '<input type="range" value="12" max="1000">', role: 'slider', text: '3', expected: '123' },
  ];
  const inputs = {};
  const steps = [];
  const fields = cases.map(({ id, field, role = 'textbox', text, append = true, pressEnter = false }, index) => {
    const slot = `input_${index + 1}`;
    inputs[slot] = text;
    steps.push(
      replayStep({ action: 'click' }, replayTarget('button', `Focus ${id}`, null)),
      replayStep({ action: 'type', inputSlot: slot, append, press_enter: pressEnter }, replayTarget(role, id, null)),
    );
    const control = field.replace(/^<\w+/, `$& id="${id}" aria-label="${id}" data-agy-ref="${index + 1}"`);
    return `<button type="button">Focus ${id}</button>${control}`;
  }).join('');
  const body = `${fields}<script>
    for (const [id, selection] of ${JSON.stringify(cases.map(({ id, selection }) => [id, selection]))}) {
      const field = document.getElementById(id);
      field.previousElementSibling.addEventListener('click', () => {
        field.focus();
        if (selection) field.setSelectionRange(...selection);
      });
      field.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') field.dataset.enterValue = field.value;
      });
    }
  </script>`;
  const { replayActions } = await loadReplay(buildReplayScript({ version: 2, steps }));
  await withOrdersPage(body, async (page) => {
    const readFields = () => page.locator('input, textarea').evaluateAll((fields) =>
      fields.map((field) => [field.value, field.dataset.enterValue ?? null]));
    await replayActions(page, inputs);
    const exported = await readFields();

    await page.goto(steps[0].before.url);
    const session = await page.context().newCDPSession(page);
    const controller = new CdpController();
    controller.withSession = (tabId, run) => run({ tabId });
    controller.sendCommand = (_target, method, params) => session.send(method, params);
    for (const [index, { id, selection, text, append = true, pressEnter = false }] of cases.entries()) {
      await page.getByRole('button', { name: `Focus ${id}`, exact: true }).click();
      if (selection) {
        const actual = await page.locator(`#${id}`).evaluate((field) => [field.selectionStart, field.selectionEnd]);
        assert.deepEqual(actual, selection, id);
      }
      const result = await controller.type(1, { ref: String(index + 1), text, append, press_enter: pressEnter });
      assert.equal(result.ok, true, `${id}: ${JSON.stringify(result)}`);
    }
    assert.deepEqual(exported, await readFields());
    assert.deepEqual(exported, cases.map(({ expected, pressEnter }) => [expected, pressEnter ? expected : null]));
  });
});

test('buildReplayScript does not treat a longer token as the recorded row', async () => {
  const recorded = '주문 1001';
  const script = replayScript({ kind: 'in', text: recorded, tail: '상세' });
  assert.match(script, /hasText: new RegExp\(/);
  assert.equal(script.includes(`hasText: ${JSON.stringify(recorded)}`), false);
  const { replayActions } = await loadReplay(script);

  await Promise.all([
    withOrdersPage(`
      <table>
        <tr><td>주문 10010</td><td><button id="longer" type="button">상세 보기</button></td></tr>
        <tr><td>주문 1001</td><td><button id="exact" type="button">상세 보기</button></td></tr>
      </table>
    `, async (page) => {
      await replayActions(page);
      assert.deepEqual(await clickedButtonIds(page), ['exact']);
    }),
    withOrdersPage('<table><tr><td>주문 10010</td><td><button id="longer" type="button">상세 보기</button></td></tr></table>', async (page) => {
      await assert.rejects(replayActions(page), /rows: 0/);
      assert.deepEqual(await clickedButtonIds(page), []);
    }),
  ]);
});

test('buildReplayScript keeps a following word on adjacent cells and escapes context text', async () => {
  const adjacent = replayScript({ kind: 'in', text: '주문 1001', tail: '상세' });
  const { replayActions } = await loadReplay(adjacent);
  const escaped = replayScript({ kind: 'in', text: 'C++ 1001', tail: '상세' });
  assert.ok(escaped.includes('C\\\\+\\\\+'));
  const { replayActions: replayEscaped } = await loadReplay(escaped);
  await Promise.all([
    withOrdersPage('<table><tr><td>주문 10010</td><td><button id="longer" type="button">상세 보기</button></td></tr><tr><td>주문 1001</td><td><button id="exact" type="button">상세 보기</button></td></tr></table>', async (page) => {
      await replayActions(page);
      assert.deepEqual(await clickedButtonIds(page), ['exact']);
    }),
    withOrdersPage(`
      <table>
        <tr><td>C++ 10010</td><td><button id="longer" type="button">상세 보기</button></td></tr>
        <tr><td>C++ 1001</td><td><button id="exact" type="button">상세 보기</button></td></tr>
      </table>
    `, async (page) => {
      await replayEscaped(page);
      assert.deepEqual(await clickedButtonIds(page), ['exact']);
    }),
  ]);
});

test('buildReplayScript does not click when the bounded row context is shared', async () => {
  const script = replayScript({ kind: 'in', text: '공통 메모' });
  const { replayActions } = await loadReplay(script);
  await withOrdersPage(`
    <table>
      <tr><td>공통 메모 하나</td><td><button id="one" type="button">상세 보기</button></td></tr>
      <tr><td>공통 메모 둘</td><td><button id="two" type="button">상세 보기</button></td></tr>
    </table>
  `, async (page) => {
    await assert.rejects(replayActions(page), /rows: 2/);
    assert.deepEqual(await clickedButtonIds(page), []);
  });
});

test('buildReplayScript does not click the only button when several rows share the context', async () => {
  const script = replayScript({ kind: 'in', text: '공통 메모' });
  assert.match(script, /scope_0\.evaluateAll\(readDepths,/);
  const { replayActions } = await loadReplay(script);
  await withOrdersPage(`
    <table>
      <tr><td>공통 메모 하나</td></tr>
      <tr><td>공통 메모 둘</td><td><button id="two" type="button">상세 보기</button></td></tr>
    </table>
  `, async (page) => {
    await assert.rejects(replayActions(page), /rows: 2/);
    assert.deepEqual(await clickedButtonIds(page), []);
  });
});

test('buildReplayScript does not click the only button when several groups share the name', async () => {
  const script = buildReplayScript({
    version: 2,
    steps: [replayStep({ action: 'click' }, replayTarget('button', '선택', { kind: 'group', text: '결제 수단' }))],
  });
  assert.match(script, /scope_0\.evaluateAll\(readDepths,/);
  const { replayActions } = await loadReplay(script);
  await withOrdersPage(`
    <div role="group" aria-label="결제 수단"></div>
    <div role="group" aria-label="결제 수단"><button id="only" type="button">선택</button></div>
    <fieldset><legend>결제 수단</legend><button id="fieldset" type="button">선택</button></fieldset>
  `, async (page) => {
    await assert.rejects(replayActions(page), /groups: 3/);
    assert.deepEqual(await clickedButtonIds(page), []);
  });
});

test('row context is clipped on a token boundary and records an adjacent word', async () => {
  const { getSnapshotScript } = await import('../extension/agent/snapshot/dom-snapshot.js');
  const long = '주문 1001 김철수 서울특별시 강남구 테헤란로 123 배송준비중';
  await withBrowserPage(async (page) => {
    await page.setContent(`<table><tr><td>${long}</td><td><button type="button">상세 보기</button></td></tr><tr><td>주문 2002</td><td><button type="button">상세 보기</button></td></tr></table>`);
    const snapshot = await page.evaluate((source) => eval(source), getSnapshotScript());
    const context = snapshot.interactiveElements.find((item) => item.context?.text?.startsWith('주문 1001'))?.context;
    assert.ok(context);
    assert.ok(context.text.length <= 30);
    assert.equal(long.startsWith(context.text), true);
    const next = long[context.text.length] || '';
    const word = (char) => /[\p{L}\p{N}_]/u.test(char || '');
    assert.equal(word(context.text.at(-1)) && word(next), false);
    assert.ok(context.tail?.startsWith('배송준비중'));
    assert.equal(context.idText ?? context.text, long.slice(0, 30));
    const script = replayScript(context);
    const { replayActions } = await loadReplay(script);
    const extended = `${context.text}9`;
    await Promise.all([
      withOrdersPage(`<table><tr><td>${long}</td><td><button id="exact" type="button">상세 보기</button></td></tr><tr><td>${extended}</td><td><button id="extended" type="button">상세 보기</button></td></tr></table>`, async (replayPage) => {
        replayPage.setDefaultTimeout(1000);
        await replayActions(replayPage);
        assert.deepEqual(await clickedButtonIds(replayPage), ['exact']);
      }),
      withOrdersPage(`<table><tr><td>${context.text} 배송완료</td><td><button id="other" type="button">상세 보기</button></td></tr></table>`, async (replayPage) => {
        await assert.rejects(replayActions(replayPage), /rows: 0/);
        assert.deepEqual(await clickedButtonIds(replayPage), []);
      }),
    ]);

    await page.setContent('<ul><li>카드 1234-5678<input id="card1" aria-label="카드번호" autocomplete="cc-number" value="1234-5678"></li><li>카드 1234-5678<input id="card2" aria-label="카드번호" autocomplete="cc-number" value="1234-5678"></li></ul>');
    const cards = await page.evaluate((source) => eval(source), getSnapshotScript());
    const cardContext = cards.interactiveElements.find((item) => item.ariaLabel === '카드번호')?.context;
    assert.deepEqual(cardContext, { kind: 'in', text: '카드', depth: 1 });
    assert.equal(replayScript(cardContext).includes('1234'), false);
  });
});

test('buildReplayScript does not click a clipped row context without a following word', async () => {
  const script = replayScript({ kind: 'in', text: '주문 1001 김철수 서울특별시 강남구 테헤란로 123', clipped: true });
  const { replayActions } = await loadReplay(script);
  await withOrdersPage(`
    <table>
      <tr><td>주문 1001 김철수 서울특별시 강남구 테헤란로 123 배송완료</td><td><button id="other" type="button">상세 보기</button></td></tr>
    </table>
  `, async (page) => {
    await assert.rejects(replayActions(page), /cannot be located unambiguously/);
    assert.deepEqual(await clickedButtonIds(page), []);
  });
});

test('buildReplayScript matches row context case-sensitively', async () => {
  const script = replayScript({ kind: 'in', text: '주문 abc123' });
  const { replayActions } = await loadReplay(script);
  await withOrdersPage(`
    <table>
      <tr><td>주문 ABC123</td><td><button id="upper" type="button">상세 보기</button></td></tr>
    </table>
  `, async (page) => {
    await assert.rejects(replayActions(page), /rows: 0/);
    assert.deepEqual(await clickedButtonIds(page), []);
  });
});

test('buildReplayScript waits for a late-rendered row before counting scopes', async () => {
  const script = replayScript({ kind: 'in', text: '주문 1001', tail: '상세' });
  assert.ok(script.includes("await scope_0.first().waitFor({ state: 'attached', timeout: 5000 })"));
  const { replayActions } = await loadReplay(script);
  await withOrdersPage(`
    <div id="rows"></div>
    <script>
      setTimeout(() => {
        document.getElementById('rows').innerHTML = '<table><tr><td>주문 1001</td><td><button id="late" type="button">상세 보기</button></td></tr></table>';
        for (const button of document.querySelectorAll('button')) button.addEventListener('click', () => { button.dataset.clicked = '1'; });
      }, 800);
    </script>
  `, async (page) => {
    await replayActions(page);
    assert.deepEqual(await clickedButtonIds(page), ['late']);
  });
});

test('buildReplayScript waits for a late-rendered target button', async () => {
  const script = replayScript({ kind: 'in', text: '주문 1001', tail: '상세' });
  assert.ok(script.includes('if (targetCount !== 1 || signature !== previous) stableSince = now;'));
  const { replayActions } = await loadReplay(script);
  await withOrdersPage(`
    <table><tr><td>주문 1001</td><td id="cell"></td></tr></table>
    <script>
      setTimeout(() => {
        const button = document.createElement('button');
        button.id = 'late';
        button.type = 'button';
        button.textContent = '상세 보기';
        button.addEventListener('click', () => { button.dataset.clicked = '1'; });
        document.getElementById('cell').appendChild(button);
      }, 800);
    </script>
  `, async (page) => {
    await replayActions(page);
    assert.deepEqual(await clickedButtonIds(page), ['late']);
  });
});

test('buildReplayScript counts only the row scope at the recorded depth', async () => {
  const script = replayScript({ kind: 'in', text: '주문 1001', tail: '상세', depth: 2 });
  assert.ok(script.includes('depth === 2'));
  assert.equal(script.includes('hasNot:'), false);
  const { replayActions } = await loadReplay(script);
  const outerScript = replayScript({ kind: 'in', text: '주문 1001', tail: '상세', depth: 1 });
  const { replayActions: replayOuter } = await loadReplay(outerScript);
  await Promise.all([
    withOrdersPage(`
      <article><ul>
        <li>주문 1001 <button id="one" type="button">상세 보기</button></li>
        <li>주문 1002 <button id="two" type="button">상세 보기</button></li>
      </ul></article>
    `, async (page) => {
      await replayActions(page);
      assert.deepEqual(await clickedButtonIds(page), ['one']);
    }),
    withOrdersPage(`
      <article><button id="outer" type="button">상세 보기</button><ul>
        <li>주문 1001 <button id="inner" type="button">상세 보기</button></li>
      </ul></article>
    `, async (page) => {
      await replayOuter(page);
      assert.deepEqual(await clickedButtonIds(page), ['outer']);
    }),
  ]);
});

test('buildReplayScript counts only the group scope at the recorded depth', async () => {
  const script = buildReplayScript({
    version: 2,
    steps: [replayStep({ action: 'click' }, replayTarget('button', '선택', { kind: 'group', text: '결제 수단', depth: 2 }))],
  });
  const { replayActions } = await loadReplay(script);
  const outerScript = buildReplayScript({
    version: 2,
    steps: [replayStep({ action: 'click' }, replayTarget('button', '선택', { kind: 'group', text: '결제 수단', depth: 1 }))],
  });
  const { replayActions: replayOuter } = await loadReplay(outerScript);
  const body = `
    <div role="group" aria-label="결제 수단">
      <button id="outer" type="button">선택</button>
      <div role="group" aria-label="결제 수단"><button id="inner" type="button">선택</button></div>
    </div>
  `;
  await Promise.all([
    withOrdersPage(body, async (page) => {
      await replayActions(page);
      assert.deepEqual(await clickedButtonIds(page), ['inner']);
    }),
    withOrdersPage(body, async (page) => {
      await replayOuter(page);
      assert.deepEqual(await clickedButtonIds(page), ['outer']);
    }),
  ]);
});

test('group context keeps a name longer than 30 characters intact', async () => {
  const { getSnapshotScript } = await import('../extension/agent/snapshot/dom-snapshot.js');
  const longName = '아주 긴 그룹 이름 결제 수단 선택 영역 문구입니다 추가 설명';
  await withBrowserPage(async (page) => {
    await page.setContent(`
      <div role="group" aria-label="${longName}"><button type="button">선택</button></div>
      <div role="group" aria-label="다른 그룹"><button type="button">선택</button></div>
    `);
    const snapshot = await page.evaluate((source) => eval(source), getSnapshotScript());
    const context = snapshot.interactiveElements.find((item) => item.context?.text?.startsWith('아주 긴'))?.context;
    assert.deepEqual(context, { kind: 'group', text: longName, depth: 1 });
    const script = buildReplayScript({
      version: 2,
      steps: [replayStep({ action: 'click' }, replayTarget('button', '선택', context))],
    });
    const { replayActions } = await loadReplay(script);
    await withOrdersPage(`
      <div role="group" aria-label="${longName}"><button id="long" type="button">선택</button></div>
      <div role="group" aria-label="다른 그룹"><button id="other" type="button">선택</button></div>
    `, async (replayPage) => {
      await replayActions(replayPage);
      assert.deepEqual(await clickedButtonIds(replayPage), ['long']);
    });
  });
});

test('fieldset group context prefers aria-labelledby and aria-label over legend', async () => {
  const { getSnapshotScript } = await import('../extension/agent/snapshot/dom-snapshot.js');
  const body = `
    <form>
      <fieldset aria-label="배송 정보">
        <legend>결제 수단</legend>
        <button id="recorded" type="button">선택</button>
      </fieldset>
    </form>
    <fieldset>
      <legend>결제 수단</legend>
      <button id="decoy" type="button">선택</button>
    </fieldset>
    <span id="ship-method-label">수령 방법</span>
    <fieldset aria-labelledby="ship-method-label" aria-label="배송 옵션">
      <legend>결제 수단</legend>
      <button id="labelledby-btn" type="button">적용</button>
    </fieldset>
    <button id="plain-btn" type="button">적용</button>
  `;
  await withBrowserPage(async (page) => {
    await page.setContent(body);
    const snapshot = await page.evaluate((source) => eval(source), getSnapshotScript());
    const contextOfText = (text) => snapshot.interactiveElements.find((item) => item.context?.text === text)?.context;
    assert.deepEqual(contextOfText('배송 정보'), { kind: 'group', text: '배송 정보', depth: 1 });
    assert.deepEqual(contextOfText('수령 방법'), { kind: 'group', text: '수령 방법', depth: 1 });
    assert.deepEqual(contextOfText('결제 수단'), { kind: 'group', text: '결제 수단', depth: 1 });
    await Promise.all([['선택', '배송 정보', 'recorded'], ['적용', '수령 방법', 'labelledby-btn']].map(async ([name, text, id]) => {
      const script = buildReplayScript({
        version: 2,
        steps: [replayStep({ action: 'click' }, replayTarget('button', name, contextOfText(text)))],
      });
      const { replayActions } = await loadReplay(script);
      await withOrdersPage(body, async (replayPage) => {
        await replayActions(replayPage);
        assert.deepEqual(await clickedButtonIds(replayPage), [id]);
      });
    }));
  });
});

test('buildReplayScript does not search by a clipped group name', async () => {
  const script = buildReplayScript({
    version: 2,
    steps: [replayStep({ action: 'click' }, replayTarget('button', '선택', { kind: 'group', text: '아주 긴 그룹 이름', clipped: true }))],
  });
  assert.match(script, /Replay step 0 cannot be located unambiguously \(role: button, name: 선택\)/);
  assert.equal(script.includes("getByRole('group'"), false);
  assert.equal(script.includes('.click('), false);
  const { replayActions } = await loadReplay(script);
  const calls = [];
  const page = { goto: async (url) => calls.push(url) };
  await assert.rejects(replayActions(page), /Replay step 0.*role: button.*name: 선택/);
  assert.deepEqual(calls, ['https://example.com/orders']);
});

test('group context is clipped below the saved region limit', async () => {
  const { getSnapshotScript } = await import('../extension/agent/snapshot/dom-snapshot.js');
  await withBrowserPage(async (page) => {
    await page.setContent(`
      <div role="dialog" aria-label="${'나'.repeat(40)}">
        <div role="group" aria-label="${'가'.repeat(900)}"><button type="button">선택</button></div>
      </div>
      <div role="group" aria-label="다른 그룹"><button type="button">선택</button></div>
    `);
    const snapshot = await page.evaluate((source) => eval(source), getSnapshotScript());
    const element = snapshot.interactiveElements.find((item) => item.context?.text?.startsWith('가'));
    assert.ok(element);
    assert.equal(element.context.text.length, 850);
    assert.equal(element.context.clipped, true);
    const target = replayIdentity(element);
    assert.ok(target.region.length <= 1000);
    const script = buildReplayScript({
      version: 2,
      steps: [replayStep({ action: 'click' }, target)],
    });
    assert.ok(script);
    assert.match(script, /cannot be located unambiguously/);
  });
});

test('row context records the word before the text when the button comes first', async () => {
  const { getSnapshotScript } = await import('../extension/agent/snapshot/dom-snapshot.js');
  await withBrowserPage(async (page) => {
    await page.setContent(`
      <ul>
        <li><button type="button">상세 보기</button> 주문 1001 배송준비</li>
        <li><button type="button">상세 보기</button> 주문 1002 배송준비</li>
      </ul>
    `);
    const snapshot = await page.evaluate((source) => eval(source), getSnapshotScript());
    const context = snapshot.interactiveElements.find((item) => item.context?.text?.startsWith('주문 1001'))?.context;
    assert.ok(context);
    assert.equal(context.head, '보기');
    const script = replayScript(context);
    const { replayActions } = await loadReplay(script);
    await Promise.all([
      withOrdersPage(`
        <ul>
          <li><button id="one" type="button">상세 보기</button> 주문 1001 배송준비</li>
          <li><button id="two" type="button">상세 보기</button> 주문 1002 배송준비</li>
        </ul>
      `, async (replayPage) => {
        await replayActions(replayPage);
        assert.deepEqual(await clickedButtonIds(replayPage), ['one']);
      }),
      withOrdersPage('<ul><li><button id="wrong" type="button">상세 삭제</button> 주문 1001 배송준비</li></ul>', async (replayPage) => {
        await assert.rejects(replayActions(replayPage), /rows: 0/);
        assert.deepEqual(await clickedButtonIds(replayPage), []);
      }),
    ]);
  });
});

test('buildReplayScript drops masked head and tail tokens instead of discarding the path', async () => {
  const rows = `
    <table>
      <tr><td>주문 1002</td><td><button id="two" type="button">상세 보기</button></td></tr>
      <tr><td>주문 1001</td><td><button id="one" type="button">상세 보기</button></td></tr>
    </table>
  `;
  const maskedHead = replayScript({ kind: 'in', text: '주문 1001', head: '(filled, 3 chars)', tail: '상세' });
  assert.ok(maskedHead);
  assert.equal(maskedHead.includes('(filled,'), false);
  const { replayActions } = await loadReplay(maskedHead);
  const maskedTail = replayScript({ kind: 'in', text: '주문 1001', tail: '(filled, 2 chars)' });
  assert.ok(maskedTail);
  const { replayActions: replayMaskedTail } = await loadReplay(maskedTail);
  await Promise.all([
    withOrdersPage(rows, async (page) => {
      await replayActions(page);
      assert.deepEqual(await clickedButtonIds(page), ['one']);
    }),
    withOrdersPage(`
      <table>
        <tr><td>주문 1002 배송준비</td><td><button id="two" type="button">상세 보기</button></td></tr>
        <tr><td>주문 1001 배송준비</td><td><button id="one" type="button">상세 보기</button></td></tr>
      </table>
    `, async (page) => {
      await replayMaskedTail(page);
      assert.deepEqual(await clickedButtonIds(page), ['one']);
    }),
  ]);

  const clipped = replayScript({ kind: 'in', text: '주문 1001 김철수 서울특별시 강남구 테헤란로 123', clipped: true, tail: '•••' });
  assert.ok(clipped);
  assert.equal(clipped.includes('.click('), false);
  const { replayActions: replayClipped } = await loadReplay(clipped);
  await assert.rejects(replayClipped({ goto: async () => {} }), /cannot be located unambiguously/);
});

test('row context with a first token longer than 30 characters is recorded as clipped and not clicked', async () => {
  const { getSnapshotScript } = await import('../extension/agent/snapshot/dom-snapshot.js');
  await withBrowserPage(async (page) => {
    await page.setContent(`<ul><li>${'가'.repeat(40)} <button type="button">상세 보기</button></li><li>${'나'.repeat(40)} <button type="button">상세 보기</button></li></ul>`);
    const snapshot = await page.evaluate((source) => eval(source), getSnapshotScript());
    const contexts = snapshot.interactiveElements.map((item) => item.context);
    assert.equal(contexts.length, 2);
    assert.deepEqual(contexts[0], { kind: 'in', text: '', clipped: true, depth: 1, idText: '가'.repeat(30) });
    assert.deepEqual(contexts[1], { kind: 'in', text: '', clipped: true, depth: 1, idText: '나'.repeat(30) });

    const script = replayScript(contexts[0]);
    assert.ok(script);
    assert.equal(script.includes('.click('), false);
    const { replayActions } = await loadReplay(script);
    await withOrdersPage(`<ul><li>${'가'.repeat(40)} <button id="one" type="button">상세 보기</button></li></ul>`, async (replayPage) => {
      await assert.rejects(replayActions(replayPage), /cannot be located unambiguously/);
      assert.deepEqual(await clickedButtonIds(replayPage), []);
    });
  });
});

test('saved replay matches a legacy context without scaffold-only fields', async () => {
  const legacyRowText = `${'가'.repeat(20)} ${'나'.repeat(9)}`;
  const freshRowContext = { kind: 'in', text: '가'.repeat(20), depth: 2, head: '보기', tail: '다', idText: legacyRowText };
  const element = (ref, context) => ({ ref, role: 'button', text: '상세 보기', context, region: '', type: '', flags: {} });
  const legacyTarget = { role: 'button', name: '상세 보기', label: '', region: JSON.stringify(['', { kind: 'in', text: legacyRowText }]), type: '', href: '' };
  const snapshot = { url: 'https://example.com/orders', visibleText: '주문', interactiveElements: [element(7, freshRowContext)] };
  assert.deepEqual(resolveReplayAction({ action: { action: 'click' }, target: legacyTarget }, snapshot), { action: 'click', ref: 7 });

  const legacySnapshot = { ...snapshot, interactiveElements: [element(7, { kind: 'in', text: legacyRowText })] };
  assert.deepEqual(await replayGuard(snapshot), await replayGuard(legacySnapshot));

  const duplicate = { ...snapshot, interactiveElements: [element(7, freshRowContext), element(8, { ...freshRowContext, depth: 1 })] };
  assert.equal(resolveReplayAction({ action: { action: 'click' }, target: legacyTarget }, duplicate), null);

  const groupName = '가'.repeat(36);
  const groupTarget = { ...legacyTarget, name: '선택', region: JSON.stringify(['', { kind: 'group', text: groupName.slice(0, 30) }]) };
  const groupElement = { ref: 9, role: 'button', text: '선택', context: { kind: 'group', text: groupName, depth: 1 }, region: '', type: '', flags: {} };
  assert.deepEqual(resolveReplayAction({ action: { action: 'click' }, target: groupTarget }, { interactiveElements: [groupElement] }), { action: 'click', ref: 9 });
  const groupSnapshot = { url: snapshot.url, visibleText: '주문', interactiveElements: [groupElement] };
  const legacyGroupSnapshot = { ...groupSnapshot, interactiveElements: [{ ...groupElement, context: { kind: 'group', text: groupName.slice(0, 30) } }] };
  assert.deepEqual(await replayGuard(groupSnapshot), await replayGuard(legacyGroupSnapshot));
});

test('row and group contexts record nested scope depth', async () => {
  const { getSnapshotScript } = await import('../extension/agent/snapshot/dom-snapshot.js');
  await withBrowserPage(async (page) => {
    await page.setContent(`<article><button type="button">상세 보기</button><ul><li>주문 1001 <button type="button">상세 보기</button></li></ul></article>`);
    let snapshot = await page.evaluate((source) => eval(source), getSnapshotScript());
    assert.deepEqual(snapshot.interactiveElements.map((item) => item.context?.depth), [1, 2]);

    await page.setContent(`<div role="group" aria-label="결제 수단"><button type="button">선택</button><div role="group" aria-label="결제 수단"><button type="button">선택</button></div></div>`);
    snapshot = await page.evaluate((source) => eval(source), getSnapshotScript());
    assert.deepEqual(snapshot.interactiveElements.map((item) => item.context?.depth), [1, 2]);
  });
});

test('buildReplayScript does not click when a duplicate row arrives late', async () => {
  const script = replayScript({ kind: 'in', text: '주문 1001', tail: '상세' });
  const { replayActions } = await loadReplay(script);
  await withOrdersPage(`
    <table><tr><td>주문 1001</td><td><button id="first" type="button">상세 보기</button></td></tr></table>
    <script>
      setTimeout(() => {
        const row = document.createElement('tr');
        row.innerHTML = '<td>주문 1001</td><td><button id="late" type="button">상세 보기</button></td>';
        document.querySelector('table').appendChild(row);
        const button = row.querySelector('button');
        button.addEventListener('click', () => { button.dataset.clicked = '1'; });
      }, 100);
    </script>
  `, async (page) => {
    await assert.rejects(replayActions(page), /rows: 2/);
    assert.deepEqual(await clickedButtonIds(page), []);
  });
});

test('buildReplayScript does not click when a duplicate target arrives late', async () => {
  const script = replayScript({ kind: 'in', text: '주문 1001', tail: '상세' });
  const { replayActions } = await loadReplay(script);
  await withOrdersPage(`
    <table><tr><td>주문 1001</td><td id="cell"><button id="first" type="button">상세 보기</button></td></tr></table>
    <script>
      setTimeout(() => {
        const button = document.createElement('button');
        button.id = 'late';
        button.type = 'button';
        button.textContent = '상세 보기';
        button.addEventListener('click', () => { button.dataset.clicked = '1'; });
        document.getElementById('cell').appendChild(button);
      }, 100);
    </script>
  `, async (page) => {
    await assert.rejects(replayActions(page), /cannot be located unambiguously/);
    assert.deepEqual(await clickedButtonIds(page), []);
  });
});
});
