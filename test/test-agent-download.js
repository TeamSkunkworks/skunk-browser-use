import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentDownload } from '../extension/agent/loop/agent-download.js';
import { savePdf } from '../extension/agent/cdp/cdp-download.js';
import { RunStoppedError, RunTimeLimitError } from '../extension/agent/loop/agent-loop-utils.js';

const url = 'https://example.com/page';
const document = { id: 'original', url };

for (const [label, verify, extracted, current, expected, readDocument = current] of [
  ['missing extraction ID', true, null, document, false],
  ['missing current ID', true, document, null, false],
  ['different document', true, document, { id: 'replacement', url }, false],
  ['document replaced before save', true, document, document, false, { id: 'replacement', url }],
  ['document missing before save', true, document, document, false, null],
  ['document lookup failed before save', true, document, document, false, new Error('lookup failed')],
  ['matching document', true, document, document, true],
  ['URL fallback', false, null, null, true],
]) {
  test(`download source: ${label}`, async () => {
    const saved = [];
    const controller = {
      saveDownload: async (_tabId, options) => { saved.push(options.content); return { ok: true }; },
    };
    if (verify) {
      controller.readMainDocument = async () => {
        if (readDocument instanceof Error) throw readDocument;
        return readDocument;
      };
    }
    const downloads = new AgentDownload({
      tabs: { targetTabId: 1, currentTabUrl: async () => url },
      getCdpController: () => controller,
      getSignal: () => null,
      assertRunTimeRemaining() {},
      getSecretVault: () => ({ entries: [] }),
    });
    downloads.storeDownloadSource('read', {}, 1, { ok: true, download: { text: 'content', exact: true } }, url, extracted);
    const result = await downloads.saveDownloadFromSource(1, { source: 'read', format: 'md', document: current });
    assert.equal(result.ok, expected);
    if (!expected) {
      assert.equal(result.reason, 'no_source_result');
      assert.equal(downloads.lastDownloadSources.read, null);
    }
    assert.deepEqual(saved, expected ? ['content'] : []);
  });
}

test('savePdf propagates run termination during printing, reading and post-read checks', async () => {
  for (const ErrorType of [RunStoppedError, RunTimeLimitError]) {
    for (const stage of ['Page.printToPDF', 'IO.read', 'assertTargetActive', 'Target.getTargetInfo']) {
      const error = new ErrorType();
      const closedHandles = [];
      const command = async (_target, method, params) => {
        if (method === stage) throw error;
        if (method === 'Page.printToPDF') return { stream: 'pdf' };
        if (method === 'IO.read') return { data: '%PDF', eof: true };
        if (method === 'IO.close') {
          closedHandles.push(params?.handle);
          return {};
        }
        throw new Error(method);
      };
      const controller = {
        withSession: (_tabId, fn) => fn({}),
        sendCommand: command,
        assertTargetActive() {
          if (stage === 'assertTargetActive') throw error;
        },
      };
      await assert.rejects(savePdf(controller, 42), (caught) => caught === error);
      assert.deepEqual(closedHandles, stage === 'Page.printToPDF' ? [] : ['pdf']);
    }
  }
});

test('savePdf forwards signal to Target.getTargetInfo and falls back on non-termination errors', async () => {
  const abortController = new AbortController();
  let targetInfoOptions;
  let assertTargetActiveCalls = 0;
  const controller = {
    withSession: (_tabId, fn) => fn({}),
    sendCommand: async (_target, method, _params, _timeout, options) => {
      if (method === 'Page.printToPDF') return { stream: 'pdf' };
      if (method === 'IO.read') return { data: '%PDF', eof: true };
      if (method === 'IO.close') return {};
      if (method === 'Target.getTargetInfo') {
        targetInfoOptions = options;
        throw new Error('target info failed');
      }
      throw new Error(method);
    },
    assertTargetActive() {
      assertTargetActiveCalls += 1;
    },
  };
  const result = await savePdf(controller, 42, { signal: abortController.signal });
  assert.equal(targetInfoOptions?.signal, abortController.signal);
  assert.equal(assertTargetActiveCalls, 2);
  assert.deepEqual(result, { ok: false, reason: 'download_failed', downloadState: 'failed' });
});

test('savePdf propagates CDP abort, deadline and dialog flag errors', async () => {
  const flagErrors = [
    Object.assign(new Error('CDP command aborted'), { isAborted: true }),
    Object.assign(new Error('CDP 응답 시간 초과'), { isCommandTimeout: true, isDeadlineExceeded: true }),
    Object.assign(new Error('Dialog opened'), { isDialogOpened: true }),
  ];
  for (const error of flagErrors) {
    for (const stage of ['Page.printToPDF', 'IO.read', 'Target.getTargetInfo']) {
      const closedHandles = [];
      const controller = {
        withSession: (_tabId, fn) => fn({}),
        sendCommand: async (_target, method, params) => {
          if (method === stage) throw error;
          if (method === 'Page.printToPDF') return { stream: 'pdf' };
          if (method === 'IO.read') return { data: '%PDF', eof: true };
          if (method === 'IO.close') {
            closedHandles.push(params?.handle);
            return {};
          }
          throw new Error(method);
        },
        assertTargetActive() {},
      };
      await assert.rejects(savePdf(controller, 42), (caught) => caught === error);
      assert.deepEqual(closedHandles, stage === 'Page.printToPDF' ? [] : ['pdf']);
    }
  }
});

test('savePdf returns failed result on command timeout without deadline exceeded', async () => {
  for (const stage of ['Page.printToPDF', 'IO.read']) {
    const error = Object.assign(new Error('CDP 응답 시간 초과: command'), {
      isCommandTimeout: true,
      isDeadlineExceeded: false,
    });
    const closedHandles = [];
    const controller = {
      withSession: (_tabId, fn) => fn({}),
      sendCommand: async (_target, method, params) => {
        if (method === stage) throw error;
        if (method === 'Page.printToPDF') return { stream: 'pdf' };
        if (method === 'IO.read') return { data: '%PDF', eof: true };
        if (method === 'IO.close') {
          closedHandles.push(params?.handle);
          return {};
        }
        throw new Error(method);
      },
      assertTargetActive() {},
    };
    const result = await savePdf(controller, 42);
    assert.deepEqual(result, { ok: false, reason: error.message, downloadState: 'failed' });
    assert.deepEqual(closedHandles, stage === 'Page.printToPDF' ? [] : ['pdf']);
  }
});

test('savePdf rejects when signal is aborted before printing or after reading', async () => {
  for (const abortAt of ['entry', 'afterRead', 'afterTargetInfo']) {
    for (const reason of [undefined, new RunStoppedError(), new RunTimeLimitError()]) {
      const abortController = new AbortController();
      if (abortAt === 'entry') abortController.abort(reason);
      const closedHandles = [];
      const controller = {
        withSession: (_tabId, fn) => fn({}),
        sendCommand: async (_target, method, params) => {
          if (method === 'Page.printToPDF') return { stream: 'pdf' };
          if (method === 'IO.read') {
            if (abortAt === 'afterRead') abortController.abort(reason);
            return { data: '%PDF', eof: true };
          }
          if (method === 'IO.close') {
            closedHandles.push(params?.handle);
            return {};
          }
          if (method === 'Target.getTargetInfo') {
            if (abortAt === 'afterTargetInfo') abortController.abort(reason);
            return { targetInfo: { url: 'https://example.com', title: 'Test' } };
          }
          throw new Error(method);
        },
        assertTargetActive() {},
      };
      await assert.rejects(
        savePdf(controller, 42, { signal: abortController.signal }),
        (caught) => reason ? caught === reason : caught?.isAborted === true,
      );
      assert.deepEqual(closedHandles, abortAt === 'entry' ? [] : ['pdf']);
    }
  }
});

test('savePdf propagates cancellation while tab metadata is pending', async (t) => {
  const originalChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = originalChrome; });
  const abortController = new AbortController();
  let startTabLookup;
  const tabLookup = new Promise((resolve) => { startTabLookup = resolve; });
  globalThis.chrome = { tabs: { get: () => {
    startTabLookup();
    return new Promise(() => {});
  } } };
  const commands = [];
  const controller = {
    withSession: (_tabId, fn) => fn({}),
    sendCommand: async (_target, method) => {
      commands.push(method);
      if (method === 'Page.printToPDF') return { stream: 'pdf' };
      if (method === 'IO.read') return { data: '%PDF', eof: true };
      if (method === 'IO.close') return {};
      throw new Error(method);
    },
  };
  const saved = savePdf(controller, 42, { signal: abortController.signal });
  await tabLookup;
  const reason = new RunStoppedError();
  abortController.abort(reason);
  await assert.rejects(Promise.race([saved, new Promise((resolve) => setImmediate(resolve))]), (caught) => caught === reason);
  assert.deepEqual(commands, ['Page.printToPDF', 'IO.read', 'IO.close']);
});
