import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  appendBoundedText,
  createBoundedLineReader,
  createReasoningBuffer,
  REASONING_TURN_LIMIT,
  STREAM_LINE_LIMIT,
} from '../bridge/backends/cli-output-limits.js';
import { runAgentProcess } from '../bridge/backends/agent-process.js';
import { actionSchemaFor, agyLaunch, checkAgyStatus } from '../bridge/backends/agy-client.js';
import { AgySession } from '../bridge/backends/agy-session.js';
import { codexBackend } from '../bridge/backends/codex-backend.js';
import { claudeBackend } from '../bridge/backends/claude-backend.js';
import { normalizeMcpAllowedHosts } from '../extension/mcp/mcp-policy.js';
import { acquireWindowsPsLock } from './test-helpers.js';

let releaseWindowsPsLock = () => {};
before(async () => {
  releaseWindowsPsLock = await acquireWindowsPsLock();
});
after(() => {
  releaseWindowsPsLock();
});

function makeNodeCli(scriptBody) {
  return {
    path: process.execPath,
    env: process.env,
    spawn(args, options = {}) {
      return spawn(process.execPath, ['-e', scriptBody, '--', ...args], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        ...options,
      });
    },
  };
}

function writeFakeAgyScript(dir, nodeCode) {
  const jsPath = path.join(dir, 'fake-agy.mjs');
  fs.writeFileSync(jsPath, nodeCode, 'utf8');
  if (process.platform === 'win32') {
    const cmdPath = path.join(dir, 'fake-agy.cmd');
    fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, 'utf8');
    return cmdPath;
  }
  const shPath = path.join(dir, 'fake-agy.sh');
  fs.writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, { mode: 0o755 });
  return shPath;
}

test('createBoundedLineReader decodes split UTF-8 and CRLF chunks and enforces line limit', () => {
  const lines = [];
  let exceeded = 0;
  const reader = createBoundedLineReader({
    maxLineLength: 64,
    onLine: (line) => lines.push(line),
    onLimitExceeded: () => { exceeded += 1; },
  });

  const payload = Buffer.from('{"text":"안녕하세요🚀"}\r\n{"text":"두번째"}\n', 'utf8');
  for (let i = 0; i < payload.length; i += 2) {
    reader.push(payload.subarray(i, i + 2));
  }
  reader.end();

  assert.equal(exceeded, 0);
  assert.deepEqual(lines, ['{"text":"안녕하세요🚀"}', '{"text":"두번째"}']);

  const limitedLines = [];
  let limitedExceeded = 0;
  const limitedReader = createBoundedLineReader({
    maxLineLength: 16,
    onLine: (line) => limitedLines.push(line),
    onLimitExceeded: () => { limitedExceeded += 1; },
  });
  limitedReader.push(Buffer.from('a'.repeat(10), 'utf8'));
  limitedReader.push(Buffer.from('b'.repeat(10), 'utf8'));
  limitedReader.push(Buffer.from('\n{"ok":true}\n', 'utf8'));
  limitedReader.end();

  assert.equal(limitedExceeded, 1);
  assert.deepEqual(limitedLines, []);
});

test('createReasoningBuffer and appendBoundedText cap accumulated text', () => {
  const buffer = createReasoningBuffer(20);
  buffer.push('first-thought');
  buffer.push('second-thought');
  buffer.push('third-thought');
  const flushed = buffer.flush();
  assert.ok(flushed.length <= 20);
  assert.ok(flushed.startsWith('first-thought\n'));
  assert.equal(buffer.flush(), '');

  let text = '';
  for (let i = 0; i < 10; i += 1) {
    text = appendBoundedText(text, '1234567890', 25);
  }
  assert.equal(text.length, 25);
});

test('runAgentProcess fails on oversized stream line and preserves split UTF-8 records', async () => {
  const splitUtf8Cli = makeNodeCli(`
    const chunks = [
      Buffer.from('{"text":"한글', 'utf8'),
      Buffer.from('테스트', 'utf8'),
    ];
    const emoji = Buffer.from('🚀"}\\n', 'utf8');
    process.stdout.write(chunks[0]);
    setTimeout(() => {
      process.stdout.write(Buffer.concat([chunks[1], emoji.subarray(0, 2)]));
      setTimeout(() => {
        process.stdout.write(emoji.subarray(2));
      }, 10);
    }, 10);
  `);
  const received = [];
  const oversizedCli = makeNodeCli(`
    process.stdout.write('x'.repeat(2048));
    setTimeout(() => process.exit(0), 5000);
  `);
  const noisyStderrCli = makeNodeCli(`
    for (let i = 0; i < 200; i += 1) {
      process.stderr.write('diagnostic-line-' + i + '-' + 'z'.repeat(100) + '\\n');
    }
    process.exit(1);
  `);
  const [okResult, , noisyResult] = await Promise.all([
    runAgentProcess(splitUtf8Cli, [], {
      input: '',
      onLine: (line) => received.push(line),
    }),
    assert.rejects(
      () => runAgentProcess(oversizedCli, [], {
        input: '',
        maxLineLength: 512,
        onLine: () => {},
      }),
      (err) => err?.code === 'lineLimitExceeded',
    ),
    runAgentProcess(noisyStderrCli, [], {
      input: '',
      onLine: () => {},
    }),
  ]);
  assert.equal(okResult.code, 0);
  assert.deepEqual(received, ['{"text":"한글테스트🚀"}']);
  assert.equal(noisyResult.code, 1);
  assert.ok(noisyResult.stderr.length <= 4096);
});

test('agy status and sessions allow runtime environment variables without exposing host secrets', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-env-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const secretKeys = ['AGY_BRIDGE_TOKEN', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'XAI_API_KEY', 'UNRELATED_SECRET'];
  const homeKeys = ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'APPDATA', 'LOCALAPPDATA'];
  const hostHome = path.join(dir, 'host-home');
  const agyPath = writeFakeAgyScript(dir, `
    import { createInterface } from 'node:readline';
    import path from 'node:path';
    const secretKeys = ${JSON.stringify(secretKeys)};
    const homeKeys = ${JSON.stringify(homeKeys)};
    const hostHome = ${JSON.stringify(hostHome)};
    const filtered = secretKeys.every((key) => !(key in process.env)) &&
      process.env.HTTPS_PROXY === 'http://proxy.example.test:8080' && Boolean(process.env.PATH || process.env.Path);
    const originalHome = homeKeys.every((key) => process.env[key] === hostHome);
    if (process.argv.includes('models')) {
      if (!filtered || !originalHome) process.exitCode = 1;
      else console.log('gemini-3.1-pro');
    } else {
      createInterface({ input: process.stdin }).once('line', () => {
        const home = path.join(process.cwd(), 'home');
        const isolatedHome = process.env.HOME === home && process.env.USERPROFILE === home &&
          homeKeys.slice(2).every((key) => process.env[key]?.startsWith(home + path.sep));
        const message = !filtered ? 'leaked' : originalHome ? 'original' : isolatedHome ? 'isolated' : 'invalid home';
        console.log(JSON.stringify({ event: 'result', result: { structured_output: {
          action: 'done', reason: 'test', message,
        } } }));
      });
    }
  `);
  const variables = {
    ...Object.fromEntries(secretKeys.map((key) => [key, 'test-secret'])),
    ...Object.fromEntries(homeKeys.map((key) => [key, hostHome])),
    HTTPS_PROXY: 'http://proxy.example.test:8080',
    AGY_PATH: agyPath,
  };
  const previous = Object.fromEntries(Object.keys(variables).map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, variables);
  assert.equal((await checkAgyStatus()).loggedIn, true);
  for (const isolateHome of [false, true]) {
    const session = new AgySession({ agyPath, isolateHome });
    try {
      await session.start();
      const result = await session.turn({ step: 1, url: 'https://example.com/' }, AbortSignal.timeout(5000));
      assert.equal(result.action.message, isolateHome ? 'isolated' : 'original');
    } finally {
      await session.close();
    }
  }
});

test('checkAgyStatus bounds large diagnostic output to a concise summary', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-status-limit-'));
  const previousAgyPath = process.env.AGY_PATH;
  try {
    const fakeAgy = writeFakeAgyScript(dir, `
      process.stderr.write('Please run agy login: not logged in\\n');
      for (let i = 0; i < 400; i += 1) {
        process.stderr.write('verbose-diagnostic-' + i + '-' + 'e'.repeat(500) + '\\n');
        process.stdout.write('verbose-stdout-' + i + '-' + 'o'.repeat(500) + '\\n');
      }
      process.exit(1);
    `);
    process.env.AGY_PATH = fakeAgy;
    const status = await checkAgyStatus({ timeoutMs: 10000, outputLimit: 4096 });
    assert.equal(status.installed, true);
    assert.equal(status.loggedIn, false);
    assert.equal(status.reason, 'notLoggedIn');
    assert.ok(status.error.includes('Please run agy login: not logged in'));
    assert.ok(status.error.length < 400);
  } finally {
    if (previousAgyPath === undefined) delete process.env.AGY_PATH;
    else process.env.AGY_PATH = previousAgyPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('checkAgyStatus detects login hint even when it appears after outputLimit', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-status-late-hint-'));
  const previousAgyPath = process.env.AGY_PATH;
  try {
    const fakeAgy = writeFakeAgyScript(dir, `
      for (let i = 0; i < 40; i += 1) {
        process.stderr.write('verbose-diagnostic-' + i + '-' + 'e'.repeat(300) + '\\n');
      }
      process.stderr.write('Please run agy login: not logged in\\n');
      process.exit(1);
    `);
    process.env.AGY_PATH = fakeAgy;
    const status = await checkAgyStatus({ timeoutMs: 10000, outputLimit: 4096 });
    assert.equal(status.installed, true);
    assert.equal(status.loggedIn, false);
    assert.equal(status.reason, 'notLoggedIn');
    assert.ok(status.error.includes('Please run agy login: not logged in'));
  } finally {
    if (previousAgyPath === undefined) delete process.env.AGY_PATH;
    else process.env.AGY_PATH = previousAgyPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('checkAgyStatus parses complete model records past outputLimit under bounded model limits', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-status-models-'));
  const previousAgyPath = process.env.AGY_PATH;
  try {
    const fakeAgy = writeFakeAgyScript(dir, `
      for (let i = 0; i < 40; i += 1) {
        process.stdout.write('Fetching models progress ' + i + ' ' + 'p'.repeat(200) + '\\n');
      }
      process.stdout.write('gemini-2.5-pro\\n');
      process.stdout.write('oversized-model-' + 'x'.repeat(600) + '\\n');
      process.stdout.write('claude-sonnet-4-5\\n');
      process.stdout.write('gpt-5-mini\\n');
      process.exit(0);
    `);
    process.env.AGY_PATH = fakeAgy;
    const [status, overflowStatus] = await Promise.all([
      checkAgyStatus({
        timeoutMs: 10000,
        outputLimit: 512,
        maxModels: 3,
        maxModelLineLength: 128,
      }),
      checkAgyStatus({
        timeoutMs: 10000,
        outputLimit: 512,
        maxModels: 2,
        maxModelLineLength: 128,
      }),
    ]);
    assert.equal(status.installed, true);
    assert.equal(status.loggedIn, true);
    assert.deepEqual(status.availableModels, ['gemini-2.5-pro', 'claude-sonnet-4-5', 'gpt-5-mini']);

    assert.equal(overflowStatus.installed, true);
    assert.equal(overflowStatus.loggedIn, false);
    assert.equal(overflowStatus.reason, 'noModels');
    assert.deepEqual(overflowStatus.availableModels, []);
  } finally {
    if (previousAgyPath === undefined) delete process.env.AGY_PATH;
    else process.env.AGY_PATH = previousAgyPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Windows agy wrapper rejects an oversized escaped command before spawning', () => {
  const args = ['--model', '%'.repeat(1000)];
  assert.throws(() => agyLaunch('agy.cmd', args, 'win32'), /cmd\.exe.*8191.*AGY_PATH.*agy\.exe/);
  assert.deepEqual(agyLaunch('agy.exe', args, 'win32').args, args);
});

test('Windows agy wrapper preserves quoted and backslash-ended argument boundaries', { skip: process.platform !== 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cmd-quotes-'));
  const shim = writeFakeAgyScript(dir, 'console.log(JSON.stringify(process.argv.slice(2)));');
  const args = ['--model', 'gemini\\" --agent default --allow-all "', 'abc\\', 'next'];
  try {
    const spec = agyLaunch(shim, args, 'win32');
    const result = spawnSync(spec.command, spec.args, {
      encoding: 'utf8', windowsVerbatimArguments: true, env: { ...process.env, ...spec.envPatch },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), args);
    assert.throws(() => agyLaunch(shim, ['a\necho bad'], 'win32'), /line breaks/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Windows agy wrapper has space for deep installation paths and ordinary local schemas', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    for (const scope of ['full', 'local-read', 'computer']) {
      const agyPath = `C:\\${'folder\\'.repeat(30)}agy.cmd`;
      const session = new AgySession({ agyPath, scope, model: 'gemini-3.8-flash-high' });
      assert.doesNotThrow(() => agyLaunch(agyPath, session.args(), 'win32'));
    }
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
});

test('agy receives a usable MCP schema with a large host list', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mcp-hosts-'));
  const hosts = normalizeMcpAllowedHosts(Array.from({ length: 250 }, (_, i) =>
    `${String(i).padStart(3, '0')}${'a'.repeat(60)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(61)}`));
  const agyPath = writeFakeAgyScript(dir, `
    import { createInterface } from 'node:readline';
    const schema = JSON.parse(process.argv[process.argv.indexOf('--json-schema') + 1]);
    const { action } = schema.properties;
    const { pattern } = schema.then.properties.url;
    const input = createInterface({ input: process.stdin });
    input.once('line', (line) => {
      const ready = action.enum.includes('navigate') && !action.enum.includes('javascript')
        && 'HTTP://example.com/'.match(pattern) && !'ftp://example.com/'.match(pattern)
        && line.includes(${JSON.stringify(hosts.join(', '))});
      console.log(JSON.stringify({
        event: 'result',
        result: { structured_output: { action: 'done', reason: 'checked schema and prompt', message: ready ? 'ready' : 'invalid first turn', goalAchieved: Boolean(ready) } },
      }));
    });
  `);
  const session = new AgySession({ agyPath, mcpAllowedHosts: hosts });
  try {
    assert.equal(hosts.length, 250);
    assert.ok(Buffer.byteLength(JSON.stringify(actionSchemaFor('browser', hosts))) >= 128 * 1024);
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'linux' });
    try {
      const args = session.args();
      const schemaArg = args[args.indexOf('--json-schema') + 1];
      assert.ok(Buffer.byteLength(schemaArg) <= 32 * 1024);
      assert.equal(schemaArg, JSON.stringify(actionSchemaFor('browser', hosts, { includeHosts: false, includeBatchDescriptions: false })));
      const smallSession = new AgySession({ agyPath, mcpAllowedHosts: ['example.com'] });
      const smallArgs = smallSession.args();
      const { pattern } = JSON.parse(smallArgs[smallArgs.indexOf('--json-schema') + 1]).then.properties.url;
      assert.match('https://EXAMPLE.com/', new RegExp(pattern));
      assert.doesNotMatch('https://other.example/', new RegExp(pattern));
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
    await session.start();
    const result = await session.turn({ step: 1, url: `https://${hosts[0]}/` }, AbortSignal.timeout(5000));
    assert.equal(result.action.message, 'ready');
  } finally {
    await session.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AgySession enforces stream line limit, caps per-turn reasoning, and decodes split UTF-8', async () => {
  const okDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-session-limit-ok-'));
  const hugeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-session-limit-huge-'));
  try {
    const okAgy = writeFakeAgyScript(okDir, `
      process.stdin.setEncoding('utf8');
      let buf = '';
      process.stdin.on('data', (chunk) => {
        buf += chunk;
        if (!buf.includes('\\n')) return;
        buf = '';
        for (let i = 0; i < 40; i += 1) {
          process.stdout.write(JSON.stringify({ event: 'thought', text: 'step-' + i + '-' + 'r'.repeat(60) }) + '\\n');
        }
        const resultBuf = Buffer.from(JSON.stringify({ event: 'result', result: { text: '완료🎉' } }) + '\\n', 'utf8');
        process.stdout.write(resultBuf.subarray(0, 35));
        setTimeout(() => process.stdout.write(resultBuf.subarray(35)), 10);
      });
    `);
    const hugeLineAgy = writeFakeAgyScript(hugeDir, `
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', () => {
        process.stdout.write('{"event":"result","pad":"' + 'x'.repeat(2048) + '"}\\n');
      });
    `);
    const runOkSession = async () => {
      const session = new AgySession({
        agyPath: okAgy,
        maxLineLength: STREAM_LINE_LIMIT,
        maxReasoningLength: 256,
      });
      await session.start();
      try {
        const result = await session.sendTurn([{ kind: 'message', text: 'hello' }]);
        assert.equal(result.result.text, '완료🎉');
        assert.ok(result.reasoning.length <= 256);
      } finally {
        await session.close();
      }
    };
    const runHugeLineSession = async () => {
      const limitedSession = new AgySession({
        agyPath: hugeLineAgy,
        maxLineLength: 256,
      });
      await limitedSession.start();
      try {
        await assert.rejects(
          () => limitedSession.sendTurn([{ kind: 'message', text: 'hello' }]),
          (err) => err?.code === 'AGY_STREAM_LINE_LIMIT',
        );
      } finally {
        await limitedSession.close();
      }
    };
    if (process.platform === 'win32') {
      await runOkSession();
      await runHugeLineSession();
    } else {
      await Promise.all([runOkSession(), runHugeLineSession()]);
    }
  } finally {
    fs.rmSync(okDir, { recursive: true, force: true });
    fs.rmSync(hugeDir, { recursive: true, force: true });
  }
});

test('codexBackend and claudeBackend cap per-turn reasoning accumulation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backend-reasoning-limit-'));
  try {
    const codexCli = makeNodeCli(`
      process.stdin.resume();
      process.stdin.on('end', () => {
        console.log(JSON.stringify({ type: 'thread.started', thread_id: '11111111-1111-4111-8111-111111111111' }));
        console.log(JSON.stringify({ type: 'turn.started' }));
        for (let i = 0; i < 80; i += 1) {
          console.log(JSON.stringify({ type: 'item.completed', item: { type: 'reasoning', text: 'c'.repeat(2000) } }));
        }
        console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '정상응답' } }));
        console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }));
      });
    `);
    const codexTransport = await codexBackend.createTransport({ cli: codexCli, cwd: dir });
    try {
      const response = await codexTransport.request('test', { planOnly: true });
      assert.equal(response.text, '정상응답');
      assert.equal(response.reasoning.length, REASONING_TURN_LIMIT);
    } finally {
      await codexTransport.close();
    }

    const claudeCli = makeNodeCli(`
      process.stdin.resume();
      process.stdin.on('end', () => {
        console.log(JSON.stringify({
          type: 'system',
          subtype: 'init',
          session_id: '22222222-2222-4222-8222-222222222222',
          tools: [],
          mcp_servers: [],
        }));
        for (let i = 0; i < 80; i += 1) {
          console.log(JSON.stringify({
            type: 'assistant',
            message: { content: [{ type: 'thinking', thinking: 't'.repeat(2000) }] },
          }));
        }
        console.log(JSON.stringify({
          type: 'result',
          subtype: 'success',
          is_error: false,
          session_id: '22222222-2222-4222-8222-222222222222',
          result: '정상응답',
          usage: { input_tokens: 10, output_tokens: 5 },
        }));
      });
    `);
    const claudeTransport = claudeBackend.createTransport({ cli: claudeCli, cwd: dir });
    try {
      const response = await claudeTransport.request('test');
      assert.equal(response.text, '정상응답');
      assert.equal(response.reasoning.length, REASONING_TURN_LIMIT);
    } finally {
      await claudeTransport.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
