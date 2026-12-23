import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeGifFrame, rasterizeGifFrames, releaseBitmap } from '../extension/agent/media/gif-frames.js';
import { encodeGifInWorker } from '../extension/agent/media/gif-worker-client.js';
import { countPdfPages } from '../extension/agent/page-tools.js';
import { agentSettingKey } from '../extension/shared/agent-backend.js';
import { serializeAnswerTables } from '../extension/shared/answer-tables.js';

for (const mode of ['postMessage', 'messageerror']) {
  test(`GIF worker terminates and rejects on ${mode}`, { timeout: 1000 }, async () => {
    const failure = new Error('postMessage failed');
    let terminations = 0;
    const worker = {
      postMessage() {
        if (mode === 'postMessage') throw failure;
        queueMicrotask(() => worker.onmessageerror?.());
      },
      terminate() { terminations++; },
    };
    await assert.rejects(encodeGifInWorker([], {}, () => worker), mode === 'postMessage' ? failure : /response could not be decoded/);
    assert.equal(terminations, 1);
  });
}

test('GIF retries at original size when bitmap resize options are rejected', async (t) => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 8, 8, 1, 224, 2, 128, 0]);
  const original = { width: 640, height: 480 };
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap');
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'createImageBitmap', previous);
    else delete globalThis.createImageBitmap;
  });
  const createBitmap = t.mock.fn(async (_blob, ...options) => {
    if (options.length) throw new TypeError('resize options not supported');
    return original;
  });
  Object.defineProperty(globalThis, 'createImageBitmap', { configurable: true, value: createBitmap });

  assert.equal(await decodeGifFrame(jpeg.toString('base64')), original);
  const calls = createBitmap.mock.calls.map(({ arguments: args }) => args);
  assert.equal(calls.length, 2);
  const [[blob, options], retry] = calls;
  assert.deepEqual(options, { resizeWidth: 320, resizeHeight: 240, resizeQuality: 'low' });
  assert.deepEqual(retry, [blob]);
});

test('GIF keeps valid frames in order without mutating the input', async () => {
  const input = Object.freeze(['broken-start', 'first', 'broken-middle', 'second']);
  const released = [];
  const rasterized = [];
  let pixel;
  const frames = await rasterizeGifFrames(input, {
    async decodeFrame(frame) {
      if (frame.startsWith('broken')) throw new Error('bad JPEG');
      return { id: frame, width: 640, height: 480, color: frame === 'first' ? 10 : 20 };
    },
    createCanvas() {
      return { getContext: () => ({
        drawImage(bitmap) { pixel = bitmap.color; },
        getImageData() { return { data: Uint8ClampedArray.of(pixel, 0, 0, 255) }; },
      }) };
    },
    releaseFrame: ({ id }) => released.push(id),
    onFrame: (frame) => rasterized.push(frame),
  });
  assert.deepEqual(frames.map(({ width, height, rgba }) => [width, height, rgba[0]]), [[320, 240, 10], [320, 240, 20]]);
  assert.deepEqual(released, ['first', 'second']);
  assert.deepEqual(rasterized, ['first', 'second']);
  assert.deepEqual(await rasterizeGifFrames(Object.freeze(['bad']), {
    async decodeFrame() { throw new Error('bad JPEG'); },
  }), []);
});

test('releaseBitmap closes bitmaps and leaves non-bitmap inputs including src untouched', () => {
  let closed = 0;
  releaseBitmap({ close() { closed++; } });
  assert.equal(closed, 1);
  const imageLike = { width: 320, height: 240, src: 'data:image/jpeg;base64,abc' };
  assert.doesNotThrow(() => {
    releaseBitmap(null);
    releaseBitmap(undefined);
    releaseBitmap({ width: 320, height: 240 });
    releaseBitmap(imageLike);
  });
  assert.equal(imageLike.src, 'data:image/jpeg;base64,abc');
});

test('PDF counts the full tree when intermediate nodes precede the root', () => {
  const pdf = `%PDF-1.7
1 0 obj
<< /Type /Pages /Parent 4 0 R /Count 2 /Kids [5 0 R 6 0 R] >>
endobj
2 0 obj
<< /Count 3 /Type /Pages /Parent 4 0 R /Kids [7 0 R 8 0 R 9 0 R] >>
endobj
3 0 obj
<< /Length 35 >>
stream
<< /Type /Pages /Count 1000 >> (
endstream
endobj
4 0 obj
<< /Type /Pages /Metadata << /Count 90 /Details << /Example (<< /Type /Pages /Count 99 >>) >> >> /Count 5 /Kids [1 0 R 2 0 R] >>
endobj`;
  assert.equal(countPdfPages(pdf), 5);
  assert.equal(countPdfPages(Array.from(new TextEncoder().encode(pdf), (byte) => Uint8Array.of(byte))), 5);
  assert.equal(countPdfPages('<< /Type /Page >>\n<< /Type /Page >>\n<< /Type /PagesTree /Count 27 >>'), 2);
  assert.equal(countPdfPages('<< /Count 4 >>'), 4);
  assert.equal(countPdfPages(''), 1);
});

test('table export includes fragment-level tables but not nested tables', () => {
  const table = { parentElement: null, rows: [{ cells: [{ innerText: 'parent' }] }] };
  const nested = { parentElement: { closest: () => table }, rows: [{ cells: [{ innerText: 'nested' }] }] };
  assert.equal(serializeAnswerTables({ querySelectorAll: () => [table, nested] }, ','), 'parent');
});

test('backend settings default to agy for empty or invalid backend values', () => {
  for (const backend of ['', null, undefined, 'unknown', 'agy']) {
    assert.equal(agentSettingKey(backend, 'preferredModel'), 'preferredModel');
  }
  assert.equal(agentSettingKey('codex', 'preferredModel'), 'preferredModelCodex');
  assert.equal(agentSettingKey('claude', 'preferredEffort'), 'preferredEffortClaude');
  assert.equal(agentSettingKey('grok', 'preferredModel'), 'preferredModelGrok');
});
