import assert from 'assert';
import http from 'http';
import { chromium } from 'playwright';
import { CdpController } from '../extension/agent/cdp-controller.js';

const TAB_ID = 1;
const COMMAND_TIMEOUT_MS = 3000;
const SETTLE_BUDGET_MS = 1000;
const SECRET_PASSWORD = 'Hunter2-Secret!';
const CARD_NUMBER = '4111111111111111';

const PAGES = {
  '/click': `<html><body><button id="b" onclick="document.body.dataset.clicked='1'">확인</button></body></html>`,
  '/quiet': `<html><body><h1>quiet</h1></body></html>`,
  '/sse': `<html><body><script>new EventSource('/events');</script><p>sse</p></body></html>`,
  '/longpoll': `<html><body><script>(function poll(){fetch('/poll').finally(()=>setTimeout(poll,50));})();</script><p>longpoll</p></body></html>`,
  '/ticker': `<html><body><div id="t" data-n="0">0</div><script>let n=0;setInterval(()=>{document.getElementById('t').setAttribute('data-n',String(++n));},100);</script></body></html>`,
  '/dialog': `<html><body>
<button id="b" onclick="confirm('정말 삭제할까요?')">삭제</button>
<button id="btn-alert" onclick="alert('경고 안내')">경고</button>
<button id="btn-prompt" onclick="prompt('이름을 입력해 주세요', '기본값')">입력</button>
</body></html>`,
  '/form': `<html><body>
<label for="user">Email</label><input id="user" type="email">
<label for="pw">Password</label><input id="pw" type="password">
<input id="pw2" type="password" placeholder="Confirm password">
<label for="cc">Card number</label><input id="cc" autocomplete="cc-number">
<button type="submit">Sign in</button>
</body></html>`,
  '/find': `<html><body><main>
<div class="row"><a href="/item/0">상품 0</a> <span>가격 0원</span></div>
<table><tr><td>배송 상태</td></tr></table>
<h5>공지 제목</h5>
</main></body></html>`,
};

function startServer() {
  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://localhost');
    if (pathname === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const timer = setInterval(() => res.write('data: ping\n\n'), 500);
      req.on('close', () => clearInterval(timer));
      return;
    }
    if (pathname === '/poll') {
      const timer = setTimeout(() => {
        res.writeHead(200);
        res.end('ok');
      }, 20000);
      req.on('close', () => clearTimeout(timer));
      return;
    }
    const html = PAGES[pathname];
    if (!html) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function installChromeDebuggerShim(session) {
  const listeners = new Set();
  const emit = session.emit.bind(session);
  session.emit = (method, ...args) => {
    if (typeof method === 'string' && method.includes('.')) {
      for (const listener of listeners) listener({ tabId: TAB_ID }, method, args[0]);
    }
    return emit(method, ...args);
  };
  const runtime = { lastError: undefined };
  globalThis.chrome = {
    runtime,
    debugger: {
      attach: async () => {},
      detach: async () => {},
      sendCommand(target, method, params, callback) {
        session.send(method, params).then(
          (result) => callback(result),
          (error) => {
            runtime.lastError = { message: error.message };
            try {
              callback();
            } finally {
              runtime.lastError = undefined;
            }
          },
        );
      },
      onEvent: {
        addListener: (listener) => listeners.add(listener),
        removeListener: (listener) => listeners.delete(listener),
      },
      onDetach: { addListener() {}, removeListener() {} },
    },
  };
}

const server = await startServer();
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ headless: true });

async function withController(path, scenario) {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.on('dialog', () => {});
  installChromeDebuggerShim(await context.newCDPSession(page));
  const ctl = new CdpController();
  ctl.commandTimeoutMs = COMMAND_TIMEOUT_MS;
  try {
    await ctl.beginSession(TAB_ID);
    await page.goto(base + path);
    await scenario({ page, ctl });
  } finally {
    await ctl.endSession().catch(() => {});
    await context.close();
  }
}

async function run(name, scenario) {
  await scenario();
  console.log(`✓ ${name}`);
}

async function expectKnownBug(issue, name, scenario, expectedPattern) {
  let failure = null;
  try {
    await scenario();
  } catch (error) {
    failure = error;
  }
  if (!failure) {
    throw new Error(`${name}: #${issue} 버그가 더 이상 재현되지 않습니다. expectKnownBug를 run으로 바꾸세요`);
  }
  const message = String(failure.message);
  if (!expectedPattern.test(message)) {
    throw new Error(`${name}: #${issue} 예상과 다른 오류로 실패했습니다: ${message}`, { cause: failure });
  }
  console.log(`- ${name} (알려진 버그 #${issue}: ${message.replace(/\s+/g, ' ').slice(0, 200)})`);
}

async function readRefs(page) {
  return page.$$eval('[data-agy-ref]', (elements) =>
    Object.fromEntries(elements.filter((el) => el.id).map((el) => [el.id, el.getAttribute('data-agy-ref')])),
  );
}

try {
  await run('click: 실제 브라우저에서 마우스 이벤트로 버튼이 눌린다', () =>
    withController('/click', async ({ page, ctl }) => {
      const box = await page.locator('#b').boundingBox();
      const result = await ctl.click(TAB_ID, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
      assert.equal(result.ok, true);
      assert.equal(await page.evaluate(() => document.body.dataset.clicked), '1');
    }),
  );

  await run('find: 링크 텍스트를 스냅샷 뒤 ref로 찾는다', () =>
    withController('/find', async ({ ctl }) => {
      await ctl.takeSnapshot(TAB_ID, { vision: false });
      const result = await ctl.find(TAB_ID, { query: '상품' });
      assert.equal(result.ok, true);
      assert.ok(result.ref);
    }),
  );

  await run(`waitForSettle: 정적 페이지는 ${SETTLE_BUDGET_MS}ms 안에 안정화된다`, () =>
    withController('/quiet', async ({ ctl }) => {
      const started = Date.now();
      await ctl.waitForSettle(TAB_ID);
      assert.ok(Date.now() - started < SETTLE_BUDGET_MS);
    }),
  );

  await run('대화상자(confirm·alert·prompt)가 떠도 click과 스냅샷이 즉시 응답하고 처리가 지속된다', () =>
    withController('/dialog', async ({ page, ctl }) => {
      const confirmBox = await page.locator('#b').boundingBox();
      const confirmStart = Date.now();
      const confirmResult = await ctl.click(TAB_ID, { x: confirmBox.x + confirmBox.width / 2, y: confirmBox.y + confirmBox.height / 2 });
      assert.ok(Date.now() - confirmStart < COMMAND_TIMEOUT_MS);
      assert.equal(confirmResult.ok, true);
      assert.ok(confirmResult.dialog);
      const confirmSnap = await ctl.takeSnapshot(TAB_ID, { vision: false });
      assert.ok(confirmSnap.blockingDialog);
      assert.equal(confirmSnap.dialogType, 'confirm');
      assert.equal(confirmSnap.dialogMessage, '정말 삭제할까요?');
      const pendingClick = await ctl.click(TAB_ID, { x: 10, y: 10 });
      assert.equal(pendingClick.ok, true);
      assert.ok(pendingClick.dialog);
      await assert.rejects(ctl.sendInputCommand({ tabId: TAB_ID }, 'Input.dispatchMouseEvent', {}), /dialog opened/);
      const confirmAck = await ctl.acknowledgeDialog(TAB_ID, true);
      assert.equal(confirmAck.ok, true);
      const confirmAfterSnap = await ctl.takeSnapshot(TAB_ID, { vision: false });
      assert.strictEqual(confirmAfterSnap.blockingDialog, null);

      const alertBox = await page.locator('#btn-alert').boundingBox();
      const alertStart = Date.now();
      const alertResult = await ctl.click(TAB_ID, { x: alertBox.x + alertBox.width / 2, y: alertBox.y + alertBox.height / 2 });
      assert.ok(Date.now() - alertStart < COMMAND_TIMEOUT_MS);
      assert.equal(alertResult.ok, true);
      assert.ok(alertResult.dialog);
      const alertSnap = await ctl.takeSnapshot(TAB_ID, { vision: false });
      assert.ok(alertSnap.blockingDialog);
      assert.equal(alertSnap.dialogType, 'alert');
      assert.equal(alertSnap.dialogMessage, '경고 안내');
      const alertAck = await ctl.acknowledgeDialog(TAB_ID, true);
      assert.equal(alertAck.ok, true);
      const alertAfterSnap = await ctl.takeSnapshot(TAB_ID, { vision: false });
      assert.strictEqual(alertAfterSnap.blockingDialog, null);

      const promptBox = await page.locator('#btn-prompt').boundingBox();
      const promptStart = Date.now();
      const promptResult = await ctl.click(TAB_ID, { x: promptBox.x + promptBox.width / 2, y: promptBox.y + promptBox.height / 2 });
      assert.ok(Date.now() - promptStart < COMMAND_TIMEOUT_MS);
      assert.equal(promptResult.ok, true);
      assert.ok(promptResult.dialog);
      const promptSnap = await ctl.takeSnapshot(TAB_ID, { vision: false });
      assert.ok(promptSnap.blockingDialog);
      assert.equal(promptSnap.dialogType, 'prompt');
      assert.equal(promptSnap.dialogMessage, '이름을 입력해 주세요');
      const promptAck = await ctl.acknowledgeDialog(TAB_ID, true, '홍길동');
      assert.equal(promptAck.ok, true);
      const promptAfterSnap = await ctl.takeSnapshot(TAB_ID, { vision: false });
      assert.strictEqual(promptAfterSnap.blockingDialog, null);
    }),
  );

  await expectKnownBug(
    183,
    '라벨 붙은 비밀번호·카드 입력값은 평문으로 노출되지 않고 ref가 유지된다',
    () =>
      withController('/form', async ({ page, ctl }) => {
        await page.fill('#pw', SECRET_PASSWORD);
        await page.fill('#pw2', SECRET_PASSWORD);
        await page.fill('#cc', CARD_NUMBER);
        const first = await ctl.takeSnapshot(TAB_ID, { vision: false });
        const before = await readRefs(page);
        const second = await ctl.takeSnapshot(TAB_ID, { vision: false });
        const after = await readRefs(page);
        for (const snapshot of [first, second]) {
          const serialized = JSON.stringify(snapshot);
          assert.ok(!serialized.includes(SECRET_PASSWORD), '비밀번호 평문 노출');
          assert.ok(!serialized.includes(CARD_NUMBER), '카드번호 평문 노출');
        }
        for (const id of ['user', 'pw', 'pw2', 'cc']) {
          assert.ok(before[id], `ref 없음: ${id}`);
          assert.equal(after[id], before[id], `ref 변경: ${id}`);
        }
      }),
    /평문 노출|ref 없음|ref 변경/,
  );

  await expectKnownBug(
    189,
    'find: span·td·h5 안의 텍스트도 ref로 찾는다',
    () =>
      withController('/find', async ({ ctl }) => {
        await ctl.takeSnapshot(TAB_ID, { vision: false });
        for (const query of ['가격', '배송 상태', '공지 제목']) {
          const result = await ctl.find(TAB_ID, { query });
          assert.equal(result.ok, true, `find 실패: ${query}`);
        }
      }),
    /find 실패:/,
  );

  for (const [label, path] of [
    ['SSE 스트림이', '/sse'],
    ['롱폴링 루프가', '/longpoll'],
    ['주기적 DOM 변화(ticker)가', '/ticker'],
  ]) {
    await expectKnownBug(
      191,
      `waitForSettle: ${label} 있어도 예산 안에 반환한다`,
      () =>
        withController(path, async ({ page, ctl }) => {
          await page.waitForTimeout(300);
          const started = Date.now();
          await ctl.waitForSettle(TAB_ID);
          const elapsed = Date.now() - started;
          assert.ok(elapsed < SETTLE_BUDGET_MS, `settle 예산 초과 ${elapsed}ms`);
        }),
      /settle 예산 초과/,
    );
  }
} finally {
  try {
    await browser.close();
  } finally {
    server.closeAllConnections();
    server.close();
  }
}
