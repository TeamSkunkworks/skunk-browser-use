import assert from 'assert';
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import WebSocket from 'ws';
import { CdpController } from '../extension/agent/cdp-controller.js';

const FORM = `<label for="user">Email</label><input id="user" type="email">
<label for="pw">Password</label><input id="pw" type="password">
<input id="pw2" type="password" placeholder="Confirm password">
<label for="cc">Card number</label><input id="cc" autocomplete="cc-number">
<button type="submit">Sign in</button>`;

const FILL = `
document.getElementById('user').value = 'kim@example.com';
document.getElementById('pw').value = 'Hunter2-Secret!';
document.getElementById('pw2').value = 'Hunter2-Secret!';
document.getElementById('cc').value = '4111111111111111';
document.getElementById('cc').focus();
`;

const CHROME_PATHS = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean);

function findChrome() {
  const found = CHROME_PATHS.find((candidate) => fs.existsSync(candidate));
  if (!found) throw new Error('Chrome or Edge not found; set CHROME_PATH');
  return found;
}

async function startChrome() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-observation-'));
  const proc = spawn(findChrome(), [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    'about:blank',
  ], { stdio: 'ignore' });
  const portFile = path.join(profile, 'DevToolsActivePort');
  const deadline = Date.now() + 20000;
  let lines = [];
  while (lines.length < 2) {
    if (Date.now() > deadline) {
      proc.kill();
      throw new Error('Chrome did not expose a DevTools port');
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    try {
      if (fs.existsSync(portFile)) lines = fs.readFileSync(portFile, 'utf8').split('\n').filter(Boolean);
    } catch (_) {}
  }
  return { proc, profile, url: `ws://127.0.0.1:${lines[0]}${lines[1]}` };
}

function connect(url) {
  const ws = new WebSocket(url);
  const pending = new Map();
  let nextId = 1;
  ws.on('message', (data) => {
    const msg = JSON.parse(String(data));
    if (!msg.id || !pending.has(msg.id)) return;
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reject(new Error(`${msg.error.message}: ${msg.error.data || ''}`));
    else resolve(msg.result);
  });
  const ready = new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  return {
    ready,
    send(method, params = {}, sessionId) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      });
    },
    close() {
      ws.close();
    },
  };
}

function installChromeShim(client) {
  globalThis.chrome = {
    runtime: { lastError: undefined },
    debugger: {
      sendCommand(target, method, params, callback) {
        client.send(method, params, target.sessionId).then(
          (result) => {
            globalThis.chrome.runtime.lastError = undefined;
            callback(result);
          },
          (err) => {
            globalThis.chrome.runtime.lastError = { message: err.message };
            callback();
          },
        );
      },
    },
  };
}

async function testObservationMasksSecretsOnRealChrome() {
  console.log('\n[TEST] Labeled secret inputs stay masked and keep their refs in a real Chromium...');
  const chrome = await startChrome();
  const client = connect(chrome.url);
  try {
    await client.ready;
    const { targetId } = await client.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await client.send('Target.attachToTarget', { targetId, flatten: true });
    await client.send('Page.enable', {}, sessionId);
    await client.send('Accessibility.enable', {}, sessionId);

    const evaluate = async (expression) => {
      const result = await client.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
      return result?.result?.value;
    };

    installChromeShim(client);
    await client.send('Page.navigate', {
      url: `data:text/html,${encodeURIComponent(`<!doctype html><html><body><form>${FORM}</form></body></html>`)}`,
    }, sessionId);
    const deadline = Date.now() + 15000;
    while (!(await evaluate("Boolean(document.getElementById('pw'))"))) {
      if (Date.now() > deadline) throw new Error('Test page did not load');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await evaluate(`
      ${FILL}
      const extra = document.createElement('button');
      extra.id = 'extra';
      extra.type = 'button';
      extra.textContent = 'Extra action';
      extra.setAttribute('data-agy-ref', '9999');
      document.body.appendChild(extra);
    `);
    const controller = new CdpController();
    controller.session = { tabId: 1, target: { tabId: 1, sessionId } };
    const snapshot = await controller.takeSnapshot(1, { vision: false });
    const observed = String(snapshot.axSummary || '');
    const lines = observed.split('\n').filter(Boolean);

    assert.ok(!observed.includes('Hunter2-Secret!'), `Password plaintext leaked into observation:\n${observed}`);
    assert.ok(!observed.includes('4111111111111111'), `Card number leaked into observation:\n${observed}`);

    const observedRefs = lines.map((line) => line.match(/^\[(\d+)\]/)).filter(Boolean).map((match) => match[1]);
    assert.strictEqual(new Set(observedRefs).size, observedRefs.length, `Observation reuses a ref:\n${observed}`);
    const domRefs = await evaluate(`[...document.querySelectorAll('[data-agy-ref]')].map((el) => el.getAttribute('data-agy-ref'))`);
    for (const ref of observedRefs) {
      assert.ok(domRefs.includes(ref), `Observed ref [${ref}] does not resolve in the DOM:\n${observed}`);
    }

    const refOf = (id) => evaluate(`document.getElementById('${id}').getAttribute('data-agy-ref')`);
    const userRef = await refOf('user');
    const pwRef = await refOf('pw');
    const pw2Ref = await refOf('pw2');
    const ccRef = await refOf('cc');
    assert.ok(lines.some((line) => line.startsWith(`[${userRef}] textbox "Email" value="kim@example.com"`)), `Email row missing:\n${observed}`);
    assert.ok(lines.some((line) => line.startsWith(`[${pwRef}] textbox "Password" value="(filled, 15 chars)"`)), `Password row missing:\n${observed}`);
    assert.ok(lines.some((line) => line.startsWith(`[${pw2Ref}] textbox "Confirm password" value="(filled, 15 chars)"`)), `Confirm password row missing:\n${observed}`);
    assert.ok(lines.some((line) => line.startsWith(`[${ccRef}] textbox "Card number" value="(filled, 16 chars)"`)), `Card row missing:\n${observed}`);
    const extraRef = await refOf('extra');
    assert.notStrictEqual(extraRef, '9999', `Stale ref was not overwritten:\n${observed}`);
    assert.ok(lines.some((line) => line.startsWith(`[${extraRef}] button "Extra action"`)), `Extra button missing:\n${observed}`);
    assert.strictEqual(lines.filter((line) => line.includes('textbox "Password"')).length, 1, `Password row duplicated:\n${observed}`);
    console.log('✓ Secret values stay out of the observation and every observed ref resolves in the DOM.');
  } finally {
    client.close();
    const exited = new Promise((resolve) => chrome.proc.once('exit', resolve));
    chrome.proc.kill();
    await exited;
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        fs.rmSync(chrome.profile, { recursive: true, force: true });
        break;
      } catch (_) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
    if (fs.existsSync(chrome.profile)) {
      try { fs.rmSync(chrome.profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch (_) {}
    }
  }
}

testObservationMasksSecretsOnRealChrome().then(() => {
  console.log('\n🎉 Observation masking browser test passed.');
}).catch((err) => {
  console.error('\n❌ Observation masking browser test failed:', err);
  process.exit(1);
});
