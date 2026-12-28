import assert from 'node:assert/strict';
import test from 'node:test';
import { savePdf } from '../extension/agent/cdp/cdp-download.js';
import { RunStoppedError, RunTimeLimitError } from '../extension/agent/loop/agent-loop-utils.js';

test('savePdf propagates run termination during printing, reading and post-read checks', async () => {
  for (const ErrorType of [RunStoppedError, RunTimeLimitError]) {
    for (const stage of ['Page.printToPDF', 'IO.read', 'assertTargetActive', 'Target.getTargetInfo']) {
      const error = new ErrorType();
      const command = async (_target, method) => {
        if (method === stage) throw error;
        if (method === 'Page.printToPDF') return { stream: 'pdf' };
        if (method === 'IO.read') return { data: '%PDF', eof: true };
        if (method === 'IO.close') return {};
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
    }
  }
});
